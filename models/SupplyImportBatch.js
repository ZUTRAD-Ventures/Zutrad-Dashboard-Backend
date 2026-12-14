import mongoose from 'mongoose';
const schema=new mongoose.Schema({actor:{type:mongoose.Schema.Types.ObjectId,required:true},batchId:{type:String,required:true},entries:{type:[mongoose.Schema.Types.Mixed],default:[]},errors:{type:[mongoose.Schema.Types.Mixed],default:[]},digest:String,postingFence:{type:Number,default:0},stagedFiles:{type:[String],default:[]},leaseToken:String,leaseUntil:Date,status:{type:String,enum:['processing','complete','cancelling','cancelled'],default:'processing'}},{timestamps:true});
schema.index({actor:1,batchId:1},{unique:true});
export default mongoose.model('SupplyImportBatch',schema);
