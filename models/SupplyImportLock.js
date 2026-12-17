import mongoose from 'mongoose';
// One document per user that currently has an import running (NFSR-SUP-017). _id = user id, so the unique
// primary key makes acquisition atomic across processes. expiresAt (TTL index) frees locks of crashed workers.
const schema=new mongoose.Schema({_id:mongoose.Schema.Types.ObjectId,token:{type:String,required:true},expiresAt:{type:Date,required:true,index:{expireAfterSeconds:0}}},{versionKey:false});
export default mongoose.model('SupplyImportLock',schema);
