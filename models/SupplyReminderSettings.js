import mongoose from 'mongoose';
const schema=new mongoose.Schema({
  _id:{type:String,default:'supply'},
  overdueDays:{type:Number,default:14,min:1,max:3650,validate:Number.isSafeInteger},
  intervalDays:{type:Number,default:7,min:1,max:3650,validate:Number.isSafeInteger},
  designatedSuperAdmin:{type:mongoose.Schema.Types.ObjectId,ref:'User',default:null},
  // Explicit client-to-account authorization, not inferred from job title or email.
  borrowerContacts:[{_id:false,client:{type:mongoose.Schema.Types.ObjectId,ref:'Client',required:true},user:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true}}],
}, {timestamps:true});
export default mongoose.model('SupplyReminderSettings',schema);
