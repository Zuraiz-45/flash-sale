require("dotenv").config();

const { ObjectId } = require("mongodb");
const { connectDB } = require("./db");

let mongoClient;

const categories = ["Electronics", "Fashion", "Home", "Gaming", "Audio"];
const productExamples = {
  Electronics: ["Smartphone", "Laptop", "Tablet", "Smartwatch", "Camera"],
  Fashion: ["Jacket", "Sneakers", "Backpack", "Sweater", "Sunglasses"],
  Home: ["Coffee Maker", "Desk Lamp", "Air Purifier", "Cookware Set", "Vacuum"],
  Gaming: ["Game Controller", "Gaming Headset", "Mechanical Keyboard", "Gaming Mouse", "Console"],
  Audio: ["Wireless Earbuds", "Bluetooth Speaker", "Studio Headphones", "Soundbar", "Microphone"],
};
const brands = ["Nova", "Apex", "Lumen", "Orbit", "Vertex", "Pulse", "Summit", "Echo"];
const firstNames = [
  "Avery", "Jordan", "Taylor", "Morgan", "Riley", "Casey", "Quinn", "Cameron",
  "Drew", "Jamie", "Reese", "Skyler", "Parker", "Rowan", "Elliot", "Sage",
];
const lastNames = [
  "Brooks", "Patel", "Nguyen", "Carter", "Kim", "Rivera", "Morgan", "Singh",
  "Bennett", "Foster", "Reed", "Diaz", "Coleman", "Shah", "Turner", "Wong",
];
const storeNames = [
  "Northstar Supply", "Cedar & Circuit", "Brightline Market", "Urban Orbit",
  "Summit Goods", "Bluebird Commerce", "Copperfield Store", "Evergreen Outlet",
  "Redwood Retail", "Lighthouse Products",
];

function randomItem(items) {
  return items[Math.floor(Math.random() * items.length)];
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomDateWithinDays(days) {
  return new Date(Date.now() - Math.random() * days * 24 * 60 * 60 * 1000);
}

async function dropCollectionIfPresent(db, collectionName) {
  const collections = await db
    .listCollections({ name: collectionName }, { nameOnly: true })
    .toArray();

  if (collections.length > 0) {
    await db.collection(collectionName).drop();
  }
}

async function seedDatabase() {
  const connection = await connectDB();
  mongoClient = connection.client;
  const { db } = connection;

  for (const collectionName of [
    "users",
    "vendors",
    "products",
    "orders",
    "active_reservations",
  ]) {
    await dropCollectionIfPresent(db, collectionName);
  }

  const roles = [
    ...Array(35).fill("customer"),
    ...Array(10).fill("vendor"),
    ...Array(2).fill("admin"),
    ...Array(3).fill("support"),
  ];
  const users = roles.map((role, index) => {
    const firstName = randomItem(firstNames);
    const lastName = randomItem(lastNames);
    return {
      _id: new ObjectId(),
      name: `${firstName} ${lastName}`,
      role,
      email: `user${String(index + 1).padStart(2, "0")}@example.com`,
      phone: `+1${randomInt(2000000000, 9999999999)}`,
      cardLast4: String(randomInt(0, 9999)).padStart(4, "0"),
      createdAt: randomDateWithinDays(730),
    };
  });
  await db.collection("users").insertMany(users);

  const vendorUsers = users.filter((user) => user.role === "vendor");
  const vendorIds = Array.from({ length: 10 }, () => new ObjectId());
  const vendors = vendorIds.map((vendorId, index) => ({
    _id: vendorId,
    ownerUserId: vendorUsers[index]._id,
    storeName: storeNames[index],
    totalRevenue: Number((randomInt(25000, 850000) + Math.random()).toFixed(2)),
    duplicatedCatalog: [],
    createdAt: randomDateWithinDays(1500),
  }));
  await db.collection("vendors").insertMany(vendors);

  const products = Array.from({ length: 5000 }, (_, index) => {
    const category = categories[index % categories.length];
    const productType = productExamples[category][Math.floor(index / categories.length) % 5];
    const isFlashSale = index < 5;

    return {
      _id: new ObjectId(),
      vendorId: vendorIds[index % vendorIds.length],
      title: `${isFlashSale ? "Flash Sale " : ""}${randomItem(brands)} ${productType} ${String(index + 1).padStart(4, "0")}`,
      category,
      price: Number((randomInt(1500, 250000) / 100).toFixed(2)),
      stock: isFlashSale ? 3 : randomInt(5, 250),
      version: 1,
      locked: false,
      lockOwner: null,
      lockTime: null,
      createdAt: randomDateWithinDays(365),
    };
  });
  await db.collection("products").insertMany(products);

  for (let vendorIndex = 0; vendorIndex < vendors.length; vendorIndex += 1) {
    const catalogProducts = products
      .filter((product) => product.vendorId.equals(vendorIds[vendorIndex]))
      .slice(0, 3);

    vendors[vendorIndex].duplicatedCatalog = catalogProducts.map((product) => ({
      productId: product._id,
      title: product.title,
      price: product.price,
    }));
  }

  await db.collection("vendors").bulkWrite(
    vendors.map((vendor) => ({
      updateOne: {
        filter: { _id: vendor._id },
        update: { $set: { duplicatedCatalog: vendor.duplicatedCatalog } },
      },
    })),
  );

  const customerIds = users
    .filter((user) => user.role === "customer")
    .map((user) => user._id);
  const orders = Array.from({ length: 10000 }, () => {
    const itemCount = randomInt(1, 4);
    const items = Array.from({ length: itemCount }, () => {
      const product = randomItem(products);
      return {
        productId: product._id,
        vendorId: product.vendorId,
        title: product.title,
        qty: randomInt(1, 3),
        price: product.price,
      };
    });

    return {
      _id: new ObjectId(),
      userId: randomItem(customerIds),
      items,
      totalAmount: Number(
        items.reduce((total, item) => total + item.qty * item.price, 0).toFixed(2),
      ),
      status: "completed",
      createdAt: randomDateWithinDays(730),
    };
  });
  await db.collection("orders").insertMany(orders);

  await db.collection("products").createIndex(
    { title: "text", category: "text" },
    { name: "products_text_search" },
  );
  await db.collection("products").createIndex(
    { category: 1, price: 1, createdAt: -1 },
    { name: "products_category_price_createdAt" },
  );

  // Product lock acquisition should allow lockTime < new Date(Date.now() - 60000).
  await db.collection("products").createIndex(
    { locked: 1, lockTime: 1 },
    { name: "products_lock_lease_lookup" },
  );
  await db.collection("active_reservations").createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0, name: "active_reservations_expiry" },
  );

  console.log(
    `Seed complete: ${users.length} users, ${vendors.length} vendors, ${products.length} products, ${orders.length} orders.`,
  );
}

seedDatabase()
  .catch((error) => {
    console.error("Database seeding failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoClient) {
      try {
        await mongoClient.close();
      } catch (error) {
        console.error("Failed to close MongoDB connection:", error);
        process.exitCode = 1;
      }
    }
  });
