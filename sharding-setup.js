// Run this script in mongosh connected to a mongos router.
const databaseName = "flashsale_db";

sh.enableSharding(databaseName);
db = db.getSiblingDB(databaseName);

// Hash user IDs to distribute order writes evenly across shards.
db.orders.createIndex({ userId: "hashed" });
sh.shardCollection("flashsale_db.orders", { userId: "hashed" });

// Keep category queries targeted while distributing products by category and ID.
db.products.createIndex({ category: 1, _id: 1 });
sh.shardCollection("flashsale_db.products", { category: 1, _id: 1 });

sh.status();
db.orders.getShardDistribution();
