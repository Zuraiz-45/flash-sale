require("dotenv").config();

const express = require("express");
const cors = require("cors");
const path = require("path");
const { ObjectId } = require("mongodb");
const { connectDB } = require("./db");

const app = express();
const LEASE_MILLISECONDS = 60 * 1000;

app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.use("/public", express.static(path.join(__dirname, "public")));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function asyncHandler(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function sanitizeInput(value, depth = 0) {
  if (depth > 50) {
    throw new HttpError(400, "Request data is nested too deeply.");
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeInput(item, depth + 1));
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  const sanitized = Object.create(null);
  for (const key of Object.keys(value)) {
    // Keep client-supplied MongoDB operators and dotted paths out of query data.
    if (key.startsWith("$") || key.includes(".")) {
      continue;
    }
    sanitized[key] = sanitizeInput(value[key], depth + 1);
  }
  return sanitized;
}

app.use((req, res, next) => {
  try {
    if (req.body && typeof req.body === "object") {
      req.body = sanitizeInput(req.body);
    }
    req.sanitizedQuery = sanitizeInput(req.query);
    next();
  } catch (error) {
    next(error);
  }
});

function requireObjectId(value, fieldName) {
  if (typeof value !== "string" || !/^[a-f\d]{24}$/i.test(value)) {
    throw new HttpError(400, `${fieldName} must be a valid ObjectId.`);
  }
  return new ObjectId(value);
}

function requireUserId(value) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) {
    throw new HttpError(400, "userId must be a non-empty string.");
  }
  return value;
}

function parseNumber(value, fieldName, { min = -Infinity, integer = false } = {}) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new HttpError(400, `${fieldName} must be a valid number.`);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || (integer && !Number.isInteger(number))) {
    throw new HttpError(400, `${fieldName} must be a valid ${integer ? "integer" : "number"}.`);
  }
  return number;
}

function parseOptionalNumber(value, fieldName, options) {
  return value === undefined ? undefined : parseNumber(value, fieldName, options);
}

function findWinningStage(plan) {
  if (!plan || typeof plan !== "object") {
    return "UNKNOWN";
  }
  if (plan.stage === "IXSCAN" || plan.stage === "COLLSCAN") {
    return plan.stage;
  }

  for (const value of Object.values(plan)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const stage = findWinningStage(item);
        if (stage === "IXSCAN" || stage === "COLLSCAN") {
          return stage;
        }
      }
    } else if (value && typeof value === "object") {
      const stage = findWinningStage(value);
      if (stage === "IXSCAN" || stage === "COLLSCAN") {
        return stage;
      }
    }
  }
  return "UNKNOWN";
}

app.get(
  "/api/products",
  asyncHandler(async (req, res) => {
    const query = req.sanitizedQuery;
    const page = parseNumber(query.page === undefined ? "1" : query.page, "page", {
      min: 1,
      integer: true,
    });
    const limit = parseNumber(query.limit === undefined ? "20" : query.limit, "limit", {
      min: 1,
      integer: true,
    });
    if (limit > 100) {
      throw new HttpError(400, "limit must not exceed 100.");
    }

    const filter = {};
    if (query.search !== undefined) {
      if (typeof query.search !== "string" || query.search.trim() === "") {
        throw new HttpError(400, "search must be a non-empty string.");
      }
      filter.$text = { $search: query.search.trim() };
    }
    if (query.category !== undefined) {
      if (typeof query.category !== "string" || query.category.trim() === "") {
        throw new HttpError(400, "category must be a non-empty string.");
      }
      filter.category = query.category.trim();
    }

    const minPrice = parseOptionalNumber(query.minPrice, "minPrice", { min: 0 });
    const maxPrice = parseOptionalNumber(query.maxPrice, "maxPrice", { min: 0 });
    if (minPrice !== undefined || maxPrice !== undefined) {
      filter.price = {};
      if (minPrice !== undefined) filter.price.$gte = minPrice;
      if (maxPrice !== undefined) filter.price.$lte = maxPrice;
      if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
        throw new HttpError(400, "minPrice must not exceed maxPrice.");
      }
    }

    const { db } = await connectDB();
    const productsCollection = db.collection("products");
    const sort = { createdAt: -1, _id: 1 };
    const offset = (page - 1) * limit;
    const projection = {
      title: 1,
      vendorId: 1,
      category: 1,
      price: 1,
      stock: 1,
      version: 1,
      locked: 1,
      lockOwner: 1,
    };

    const explain = await productsCollection
      .find(filter)
      .project(projection)
      .sort(sort)
      .skip(offset)
      .limit(limit)
      .explain("executionStats");
    const products = await productsCollection
      .find(filter)
      .project(projection)
      .sort(sort)
      .skip(offset)
      .limit(limit)
      .toArray();

    res.json({
      products,
      page,
      limit,
      executionTimeMillis: explain.executionStats?.executionTimeMillis ?? null,
      totalDocsExamined: explain.executionStats?.totalDocsExamined ?? null,
      winningStage: findWinningStage(explain.queryPlanner?.winningPlan),
    });
  }),
);

app.patch(
  "/api/products/:id/optimistic",
  asyncHandler(async (req, res) => {
    const productId = requireObjectId(req.params.id, "id");
    const { newPrice, newStock, currentVersion } = req.body || {};
    if (
      typeof newPrice !== "number" ||
      !Number.isFinite(newPrice) ||
      newPrice < 0 ||
      !Number.isInteger(newStock) ||
      newStock < 0 ||
      !Number.isInteger(currentVersion) ||
      currentVersion < 1
    ) {
      throw new HttpError(400, "newPrice, newStock, and currentVersion are invalid.");
    }

    const { db } = await connectDB();
    const result = await db.collection("products").updateOne(
      { _id: productId, version: currentVersion },
      {
        $set: { price: newPrice, stock: newStock },
        $inc: { version: 1 },
      },
    );

    if (result.matchedCount === 0) {
      return res.status(409).json({
        message: "Version conflict! Document was modified by another user. Refresh and retry.",
      });
    }
    res.json({ message: "Product updated.", version: currentVersion + 1 });
  }),
);

app.post(
  "/api/products/:id/lock",
  asyncHandler(async (req, res) => {
    const productId = requireObjectId(req.params.id, "id");
    const userId = requireUserId(req.body && req.body.userId);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + LEASE_MILLISECONDS);
    const staleBefore = new Date(now.getTime() - LEASE_MILLISECONDS);
    const { db } = await connectDB();

    // Expired product leases are reclaimed by the query; TTL is only used for reservation records.
    const result = await db.collection("products").updateOne(
      {
        _id: productId,
        stock: { $gt: 0 },
        $or: [{ locked: false }, { lockTime: { $lt: staleBefore } }],
      },
      { $set: { locked: true, lockOwner: userId, lockTime: now } },
    );

    if (result.matchedCount === 0) {
      return res.status(423).json({
        message: "Item is currently reserved by another buyer or out of stock.",
      });
    }

    try {
      await db.collection("active_reservations").updateOne(
        { productId },
        { $set: { userId, expiresAt } },
        { upsert: true },
      );
    } catch (error) {
      await db.collection("products").updateOne(
        { _id: productId, lockOwner: userId },
        { $set: { locked: false, lockOwner: null, lockTime: null } },
      );
      throw error;
    }

    res.status(200).json({ message: "Product reserved for 60 seconds.", expiresAt });
  }),
);

app.post(
  "/api/products/:id/unlock",
  asyncHandler(async (req, res) => {
    const productId = requireObjectId(req.params.id, "id");
    const userId = requireUserId(req.body && req.body.userId);
    const { db } = await connectDB();

    const result = await db.collection("products").updateOne(
      { _id: productId, locked: true, lockOwner: userId },
      { $set: { locked: false, lockOwner: null, lockTime: null } },
    );
    if (result.matchedCount === 0) {
      return res.status(409).json({ message: "Product is not locked by this user." });
    }

    await db.collection("active_reservations").deleteOne({ productId, userId });
    res.json({ message: "Product unlocked." });
  }),
);

app.post(
  "/api/checkout",
  asyncHandler(async (req, res) => {
    const userId = requireUserId(req.body && req.body.userId);
    const userObjectId = requireObjectId(userId, "userId");
    const productId = requireObjectId(req.body && req.body.productId, "productId");
    const qty = req.body && req.body.qty;
    const simulateFailure = req.body && req.body.simulateFailure;
    if (!Number.isInteger(qty) || qty < 1) {
      throw new HttpError(400, "qty must be a positive integer.");
    }
    if (simulateFailure !== undefined && typeof simulateFailure !== "boolean") {
      throw new HttpError(400, "simulateFailure must be a boolean.");
    }

    const { client, db } = await connectDB();
    const session = client.startSession();
    let order;
    try {
      await session.withTransaction(
        async () => {
          const products = db.collection("products");
          const product = await products.findOne({ _id: productId }, { session });
          if (!product) {
            throw new HttpError(404, "Product not found.");
          }
          if (product.stock < qty) {
            throw new HttpError(409, "Insufficient stock.");
          }

          const lockIsActive =
            product.locked === true &&
            product.lockTime instanceof Date &&
            product.lockTime.getTime() >= Date.now() - LEASE_MILLISECONDS;
          if (lockIsActive && product.lockOwner !== userId) {
            throw new HttpError(423, "Product is reserved by another buyer.");
          }

          const stockUpdate = await products.updateOne(
            { _id: productId, stock: { $gte: qty }, version: product.version },
            {
              $inc: { stock: -qty, version: 1 },
              $set: { locked: false, lockOwner: null, lockTime: null },
            },
            { session },
          );
          if (stockUpdate.matchedCount !== 1) {
            throw new HttpError(409, "Insufficient stock or product was updated concurrently.");
          }

          order = {
            _id: new ObjectId(),
            userId: userObjectId,
            items: [
              {
                productId: product._id,
                vendorId: product.vendorId,
                title: product.title,
                qty,
                price: product.price,
              },
            ],
            totalAmount: Number((product.price * qty).toFixed(2)),
            status: "completed",
            createdAt: new Date(),
          };
          await db.collection("orders").insertOne(order, { session });

          const vendorUpdate = await db.collection("vendors").updateOne(
            { _id: product.vendorId },
            {
              $inc: { totalRevenue: product.price * qty },
              $set: { "duplicatedCatalog.$[catalogItem].price": product.price },
            },
            {
              arrayFilters: [{ "catalogItem.productId": product._id }],
              session,
            },
          );
          if (vendorUpdate.matchedCount !== 1) {
            throw new HttpError(500, "Vendor record not found; checkout was rolled back.");
          }

          if (simulateFailure === true) {
            // Throwing inside withTransaction aborts and rolls back all writes above.
            throw new HttpError(500, "Simulated failure; transaction rolled back.");
          }
          await db.collection("active_reservations").deleteOne({ productId }, { session });
        },
        {
          readConcern: { level: "snapshot" },
          writeConcern: { w: "majority" },
        },
      );
    } finally {
      await session.endSession();
    }

    res.status(201).json({ message: "Checkout completed.", order });
  }),
);

app.get(
  "/api/analytics/revenue",
  asyncHandler(async (req, res) => {
    const { db } = await connectDB();
    const pipeline = [
      { $match: { status: "completed" } },
      { $unwind: "$items" },
      {
        $lookup: {
          from: "vendors",
          localField: "items.vendorId",
          foreignField: "_id",
          as: "vendor",
        },
      },
      { $unwind: "$vendor" },
      {
        $lookup: {
          from: "products",
          localField: "items.productId",
          foreignField: "_id",
          as: "product",
        },
      },
      { $unwind: "$product" },
      {
        $group: {
          _id: {
            orderId: "$_id",
            vendorId: "$vendor._id",
            storeName: "$vendor.storeName",
            category: "$product.category",
          },
          orderRevenue: {
            $sum: { $multiply: ["$items.qty", "$items.price"] },
          },
          orderUnits: { $sum: "$items.qty" },
        },
      },
      {
        $group: {
          _id: {
            vendorId: "$_id.vendorId",
            storeName: "$_id.storeName",
            category: "$_id.category",
          },
          totalRevenue: { $sum: "$orderRevenue" },
          totalUnitsSold: { $sum: "$orderUnits" },
          avgOrderValue: { $avg: "$orderRevenue" },
        },
      },
      {
        $project: {
          _id: 0,
          vendorId: "$_id.vendorId",
          storeName: "$_id.storeName",
          category: "$_id.category",
          totalRevenue: 1,
          totalUnitsSold: 1,
          avgOrderValue: 1,
          tier: {
            $switch: {
              branches: [
                { case: { $gte: ["$totalRevenue", 50000] }, then: "Gold" },
                { case: { $gte: ["$totalRevenue", 20000] }, then: "Silver" },
              ],
              default: "Bronze",
            },
          },
        },
      },
      { $sort: { totalRevenue: -1 } },
    ];

    const results = await db.collection("orders").aggregate(pipeline).toArray();
    res.json({ results });
  }),
);

app.post(
  "/api/analytics/materialize",
  asyncHandler(async (req, res) => {
    const { db } = await connectDB();
    const pipeline = [
      { $match: { status: "completed" } },
      { $unwind: "$items" },
      {
        $lookup: {
          from: "products",
          localField: "items.productId",
          foreignField: "_id",
          as: "product",
        },
      },
      { $unwind: "$product" },
      {
        $lookup: {
          from: "vendors",
          localField: "items.vendorId",
          foreignField: "_id",
          as: "vendor",
        },
      },
      { $unwind: "$vendor" },
      {
        $group: {
          _id: {
            orderId: "$_id",
            year: { $year: "$createdAt" },
            month: { $month: "$createdAt" },
            vendorId: "$vendor._id",
            category: "$product.category",
          },
          storeName: { $first: "$vendor.storeName" },
          orderRevenue: {
            $sum: { $multiply: ["$items.qty", "$items.price"] },
          },
          orderUnits: { $sum: "$items.qty" },
        },
      },
      {
        $group: {
          _id: {
            year: "$_id.year",
            month: "$_id.month",
            vendorId: "$_id.vendorId",
            category: "$_id.category",
          },
          storeName: { $first: "$storeName" },
          totalRevenue: { $sum: "$orderRevenue" },
          totalUnitsSold: { $sum: "$orderUnits" },
          avgOrderValue: { $avg: "$orderRevenue" },
        },
      },
      {
        $project: {
          _id: 1,
          year: "$_id.year",
          month: "$_id.month",
          vendorId: "$_id.vendorId",
          storeName: 1,
          category: "$_id.category",
          totalRevenue: 1,
          totalUnitsSold: 1,
          avgOrderValue: 1,
        },
      },
      {
        $merge: {
          into: "monthly_sales_summary",
          whenMatched: "replace",
          whenNotMatched: "insert",
        },
      },
    ];

    await db.collection("orders").aggregate(pipeline).toArray();
    const summary = await db
      .collection("monthly_sales_summary")
      .find({})
      .sort({ year: -1, month: -1, totalRevenue: -1 })
      .toArray();

    res.json({ count: summary.length, summary });
  }),
);

app.get(
  "/api/views/setup-and-fetch",
  asyncHandler(async (req, res) => {
    const { db } = await connectDB();
    const viewDefinitions = [
      {
        name: "support_users_view",
        source: "users",
        pipeline: [
          {
            $set: {
              cardLast4: "$$REMOVE",
              passwordHash: "$$REMOVE",
            },
          },
          {
            $project: {
              _id: 1,
              name: 1,
              role: 1,
              email: 1,
              phone: 1,
              createdAt: 1,
            },
          },
        ],
      },
      {
        name: "vendor_orders_view",
        source: "orders",
        pipeline: [
          {
            $project: {
              _id: 0,
              status: 1,
              totalAmount: 1,
              createdAt: 1,
              items: {
                $map: {
                  input: "$items",
                  as: "item",
                  in: {
                    productId: "$$item.productId",
                    vendorId: "$$item.vendorId",
                    title: "$$item.title",
                    qty: "$$item.qty",
                    price: "$$item.price",
                  },
                },
              },
            },
          },
        ],
      },
    ];

    for (const view of viewDefinitions) {
      const existing = await db
        .listCollections({ name: view.name }, { nameOnly: true })
        .toArray();
      if (existing.length > 0) {
        await db.collection(view.name).drop();
      }
      await db.createCollection(view.name, {
        viewOn: view.source,
        pipeline: view.pipeline,
      });
    }

    const [supportUsers, vendorOrders] = await Promise.all([
      db.collection("support_users_view").find({}).limit(5).toArray(),
      db.collection("vendor_orders_view").find({}).limit(5).toArray(),
    ]);
    const rawUsers =
      req.sanitizedQuery.includeRaw === "true" && process.env.NODE_ENV !== "production"
        ? await db
            .collection("users")
            .find({})
            .project({
              _id: 1,
              name: 1,
              role: 1,
              email: 1,
              phone: 1,
              cardLast4: 1,
              passwordHash: 1,
            })
            .limit(5)
            .toArray()
        : null;

    res.json({
      rawUsers,
      supportUsersView: supportUsers,
      vendorOrdersView: vendorOrders,
    });
  }),
);

app.use("/api", (req, res) => {
  res.status(404).json({ message: "API endpoint not found." });
});

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }
  const status = Number.isInteger(error.status) ? error.status : 500;
  if (status >= 500) {
    console.error("API request failed:", error);
  }
  res.status(status).json({
    message:
      error instanceof HttpError
        ? error.message
        : status === 500
          ? "Internal server error."
          : error.message,
  });
});

async function startServer() {
  await connectDB();
  const port = Number(process.env.PORT) || 5000;
  return app.listen(port, () => {
    console.log(`Flash-sale API listening on port ${port}.`);
  });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error("Failed to start server:", error);
    process.exitCode = 1;
  });
}

module.exports = { app, startServer };
