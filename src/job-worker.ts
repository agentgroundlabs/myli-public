// Optional Railway scheduled Function, every five minutes. No timer or public server.
// Configure only MANNA_ORIGIN and the same server-side JOB_SECRET as the app.
const origin=process.env.MANNA_ORIGIN,secret=process.env.JOB_SECRET;
if(!origin||!secret||secret.length<24){console.log(JSON.stringify({job:'manna-outbox',status:'blocked',reason:'configuration_missing'}));process.exit(0);}
const target=new URL('/api/jobs/pump',origin);
if(target.protocol!=='https:'){console.log(JSON.stringify({job:'manna-outbox',status:'blocked',reason:'https_required'}));process.exit(1);}
try{const response=await fetch(target,{method:'POST',headers:{Authorization:`Bearer ${secret}`},signal:AbortSignal.timeout(20000)});console.log(JSON.stringify({job:'manna-outbox',status:response.ok?'completed':'failed',httpStatus:response.status}));process.exit(response.ok?0:1);}catch{console.log(JSON.stringify({job:'manna-outbox',status:'failed',reason:'request_failed'}));process.exit(1);}
