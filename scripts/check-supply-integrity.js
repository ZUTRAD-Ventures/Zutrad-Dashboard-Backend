import mongoose from "mongoose";
import dotenv from "dotenv";
import { checkSupplyIntegrity } from "../utils/supplyIntegrity.js";

dotenv.config();
await mongoose.connect(process.env.MONGO_URI);
const problems = await checkSupplyIntegrity();
console.log(problems.length ? problems.join("\n") : "Supply data is consistent.");
await mongoose.disconnect();
process.exit(problems.length ? 1 : 0);
