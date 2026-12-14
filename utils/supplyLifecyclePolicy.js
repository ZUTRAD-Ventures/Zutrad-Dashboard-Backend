const positiveDays=(value,fallback)=>{const n=Number(value);return Number.isSafeInteger(n)&&n>0&&n<=36500?n:fallback;};
export const requestDays=()=>positiveDays(process.env.SUPPLY_REQUEST_EXPIRY_DAYS,30);
export const retentionDays=()=>positiveDays(process.env.SUPPLY_EVIDENCE_RETENTION_DAYS,2557);
export const expiryDate=(now=new Date())=>new Date(+new Date(now)+requestDays()*86400000);
export const retentionDate=(now=new Date())=>new Date(+new Date(now)+retentionDays()*86400000);
export const isExpired=(approval,now=new Date())=>+new Date(approval.expiresAt??expiryDate(approval.createdAt))<=+now;
