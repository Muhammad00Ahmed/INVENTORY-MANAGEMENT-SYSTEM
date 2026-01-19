const express = require('express');
const Product = require('../models/Product');
const Inventory = require('../models/Inventory');
const StockMovement = require('../models/StockMovement');
const { authenticate, authorize } = require('../middleware/auth');
const { validateProduct } = require('../middleware/validation');

const router = express.Router();

// Get all products with inventory levels
router.get('/', authenticate, async (req, res) => {
  try {
    const {
      page = 1,
      limit = 50,
      category,
      search,
      warehouse,
      lowStock,
      sortBy = 'createdAt',
      order = 'desc'
    } = req.query;
    
    const query = { deletedAt: null };
    
    // Filter by category
    if (category) {
      query.category = category;
    }
    
    // Search
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { sku: { $regex: search, $options: 'i' } },
        { barcode: { $regex: search, $options: 'i' } }
      ];
    }
    
    const products = await Product.find(query)
      .limit(limit * 1)
      .skip((page - 1) * limit)
      .sort({ [sortBy]: order === 'desc' ? -1 : 1 })
      .exec();
    
    // Get inventory levels for each product
    const productsWithInventory = await Promise.all(
      products.map(async (product) => {
        const inventoryQuery = { product: product._id };
        
        if (warehouse) {
          inventoryQuery.warehouse = warehouse;
        }
        
        const inventory = await Inventory.find(inventoryQuery);
        
        const totalStock = inventory.reduce((sum, inv) => sum + inv.quantity, 0);
        const availableStock = inventory.reduce((sum, inv) => sum + inv.available, 0);
        const reservedStock = inventory.reduce((sum, inv) => sum + inv.reserved, 0);
        
        return {
          ...product.toObject(),
          inventory: {
            total: totalStock,
            available: availableStock,
            reserved: reservedStock,
            warehouses: inventory.map(inv => ({
              warehouse: inv.warehouse,
              quantity: inv.quantity,
              available: inv.available,
              reserved: inv.reserved
            }))
          },
          lowStock: totalStock <= product.reorderPoint
        };
      })
    );
    
    // Filter by low stock if requested
    let filteredProducts = productsWithInventory;
    if (lowStock === 'true') {
      filteredProducts = productsWithInventory.filter(p => p.lowStock);
    }
    
    const count = await Product.countDocuments(query);
    
    res.json({
      success: true,
      data: filteredProducts,
      totalPages: Math.ceil(count / limit),
      currentPage: page,
      total: count
    });
  } catch (error) {
    console.error('Error fetching products:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching products'
    });
  }
});

// Get single product with full inventory details
router.get('/:id', authenticate, async (req, res) => {
  try {
    const product = await Product.findById(req.params.id)
      .populate('category', 'name')
      .populate('supplier', 'name contactPerson email phone')
      .exec();
    
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }
    
    // Get inventory across all warehouses
    const inventory = await Inventory.find({ product: product._id })
      .populate('warehouse', 'name location')
      .exec();
    
    // Get recent stock movements
    const movements = await StockMovement.find({ product: product._id })
      .sort({ createdAt: -1 })
      .limit(20)
      .populate('warehouse', 'name')
      .populate('createdBy', 'firstName lastName')
      .exec();
    
    res.json({
      success: true,
      data: {
        ...product.toObject(),
        inventory,
        recentMovements: movements
      }
    });
  } catch (error) {
    console.error('Error fetching product:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching product'
    });
  }
});

// Create product
router.post('/', authenticate, authorize(['admin', 'manager']), validateProduct, async (req, res) => {
  try {
    const {
      name,
      description,
      sku,
      barcode,
      category,
      supplier,
      unitPrice,
      costPrice,
      reorderPoint,
      reorderQuantity,
      unit,
      weight,
      dimensions,
      images,
      attributes
    } = req.body;
    
    // Check if SKU already exists
    const existingProduct = await Product.findOne({ sku });
    if (existingProduct) {
      return res.status(400).json({
        success: false,
        message: 'Product with this SKU already exists'
      });
    }
    
    const product = await Product.create({
      name,
      description,
      sku,
      barcode,
      category,
      supplier,
      unitPrice,
      costPrice,
      reorderPoint: reorderPoint || 10,
      reorderQuantity: reorderQuantity || 50,
      unit: unit || 'pcs',
      weight,
      dimensions,
      images: images || [],
      attributes: attributes || {},
      createdBy: req.user.id
    });
    
    res.status(201).json({
      success: true,
      data: product,
      message: 'Product created successfully'
    });
  } catch (error) {
    console.error('Error creating product:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating product'
    });
  }
});

// Update product
router.put('/:id', authenticate, authorize(['admin', 'manager']), async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }
    
    const allowedUpdates = [
      'name', 'description', 'category', 'supplier', 'unitPrice',
      'costPrice', 'reorderPoint', 'reorderQuantity', 'unit',
      'weight', 'dimensions', 'images', 'attributes', 'status'
    ];
    
    allowedUpdates.forEach(field => {
      if (req.body[field] !== undefined) {
        product[field] = req.body[field];
      }
    });
    
    product.updatedBy = req.user.id;
    await product.save();
    
    res.json({
      success: true,
      data: product,
      message: 'Product updated successfully'
    });
  } catch (error) {
    console.error('Error updating product:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating product'
    });
  }
});

// Adjust stock
router.post('/:id/adjust-stock', authenticate, authorize(['admin', 'manager', 'warehouse']), async (req, res) => {
  try {
    const { warehouse, quantity, type, reason, reference } = req.body;
    
    const product = await Product.findById(req.params.id);
    
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }
    
    // Get or create inventory record
    let inventory = await Inventory.findOne({
      product: product._id,
      warehouse
    });
    
    if (!inventory) {
      inventory = await Inventory.create({
        product: product._id,
        warehouse,
        quantity: 0,
        available: 0,
        reserved: 0
      });
    }
    
    // Calculate new quantity
    const oldQuantity = inventory.quantity;
    let newQuantity;
    
    if (type === 'add') {
      newQuantity = oldQuantity + quantity;
    } else if (type === 'subtract') {
      newQuantity = oldQuantity - quantity;
      
      if (newQuantity < 0) {
        return res.status(400).json({
          success: false,
          message: 'Insufficient stock'
        });
      }
    } else if (type === 'set') {
      newQuantity = quantity;
    }
    
    // Update inventory
    const difference = newQuantity - oldQuantity;
    inventory.quantity = newQuantity;
    inventory.available += difference;
    await inventory.save();
    
    // Create stock movement record
    await StockMovement.create({
      product: product._id,
      warehouse,
      type: type === 'add' ? 'in' : 'out',
      quantity: Math.abs(difference),
      reason,
      reference,
      balanceBefore: oldQuantity,
      balanceAfter: newQuantity,
      createdBy: req.user.id
    });
    
    // Check if reorder needed
    if (newQuantity <= product.reorderPoint) {
      await sendLowStockAlert(product, warehouse, newQuantity);
    }
    
    res.json({
      success: true,
      data: inventory,
      message: 'Stock adjusted successfully'
    });
  } catch (error) {
    console.error('Error adjusting stock:', error);
    res.status(500).json({
      success: false,
      message: 'Error adjusting stock'
    });
  }
});

// Transfer stock between warehouses
router.post('/:id/transfer', authenticate, authorize(['admin', 'manager', 'warehouse']), async (req, res) => {
  try {
    const { fromWarehouse, toWarehouse, quantity, reason } = req.body;
    
    const product = await Product.findById(req.params.id);
    
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }
    
    // Get source inventory
    const sourceInventory = await Inventory.findOne({
      product: product._id,
      warehouse: fromWarehouse
    });
    
    if (!sourceInventory || sourceInventory.available < quantity) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient stock in source warehouse'
      });
    }
    
    // Get or create destination inventory
    let destInventory = await Inventory.findOne({
      product: product._id,
      warehouse: toWarehouse
    });
    
    if (!destInventory) {
      destInventory = await Inventory.create({
        product: product._id,
        warehouse: toWarehouse,
        quantity: 0,
        available: 0,
        reserved: 0
      });
    }
    
    // Update inventories
    sourceInventory.quantity -= quantity;
    sourceInventory.available -= quantity;
    await sourceInventory.save();
    
    destInventory.quantity += quantity;
    destInventory.available += quantity;
    await destInventory.save();
    
    // Create stock movement records
    await StockMovement.create([
      {
        product: product._id,
        warehouse: fromWarehouse,
        type: 'transfer_out',
        quantity,
        reason: `Transfer to ${toWarehouse}`,
        reference: reason,
        balanceBefore: sourceInventory.quantity + quantity,
        balanceAfter: sourceInventory.quantity,
        createdBy: req.user.id
      },
      {
        product: product._id,
        warehouse: toWarehouse,
        type: 'transfer_in',
        quantity,
        reason: `Transfer from ${fromWarehouse}`,
        reference: reason,
        balanceBefore: destInventory.quantity - quantity,
        balanceAfter: destInventory.quantity,
        createdBy: req.user.id
      }
    ]);
    
    res.json({
      success: true,
      message: 'Stock transferred successfully',
      data: {
        source: sourceInventory,
        destination: destInventory
      }
    });
  } catch (error) {
    console.error('Error transferring stock:', error);
    res.status(500).json({
      success: false,
      message: 'Error transferring stock'
    });
  }
});

// Delete product (soft delete)
router.delete('/:id', authenticate, authorize(['admin']), async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }
    
    product.deletedAt = new Date();
    product.deletedBy = req.user.id;
    await product.save();
    
    res.json({
      success: true,
      message: 'Product deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting product:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting product'
    });
  }
});

// Helper function to send low stock alert
async function sendLowStockAlert(product, warehouse, currentStock) {
  const Notification = require('../models/Notification');
  
  // Get users who should receive alerts
  const User = require('../models/User');
  const users = await User.find({
    role: { $in: ['admin', 'manager'] },
    notifications: { $in: ['low_stock'] }
  });
  
  const notifications = users.map(user => ({
    user: user._id,
    type: 'low_stock',
    title: 'Low Stock Alert',
    message: `${product.name} (SKU: ${product.sku}) is low in stock. Current: ${currentStock}, Reorder Point: ${product.reorderPoint}`,
    link: `/products/${product._id}`,
    read: false
  }));
  
  await Notification.insertMany(notifications);
}

module.exports = router;