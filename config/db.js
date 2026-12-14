import mongoose from "mongoose";
import { assertStartupCutover } from "../utils/startupCutoverGuard.js";

const connectDB = async () => {
  try {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || "mongodb://127.0.0.1:27017/zutrad";
    // Use the native driver first: connecting Mongoose can automatically initialize
    // model collections/indexes. No schema writes before legacy checks succeed.
    const probe = new mongoose.mongo.MongoClient(uri);
    try {
      await probe.connect();
      await assertStartupCutover(probe.db());
    } finally { await probe.close(); }
    await mongoose.connect(uri);
    console.log("MongoDB connected");
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
};

export default connectDB;