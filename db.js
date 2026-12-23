require("dotenv").config();

const { MongoClient } = require("mongodb");

const uri = process.env.MONGO_URI;
if (!uri) {
  throw new Error("MONGO_URI is required");
}

const client = new MongoClient(uri);
const db = client.db("flashsale_db");

let connectionPromise;

async function connectDB() {
  if (!connectionPromise) {
    connectionPromise = client.connect().catch((error) => {
      connectionPromise = undefined;
      throw error;
    });
  }

  await connectionPromise;
  return { client, db };
}

module.exports = { connectDB };
