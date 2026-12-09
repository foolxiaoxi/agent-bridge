// Stdio MCP facade. Credentials are scoped to this subprocess environment, never task text.
import {createInterface} from 'node:readline';
import {toolDefinitions} from './runtime-tools.mjs';
const url=process.env.AGENT_BRIDGE_TOOLS_URL,token=process.env.AGENT_BRIDGE_TOOLS_TOKEN;
if(!url||!token)throw new Error('missing scoped tools transport');
const endpoint=new URL(url);if(endpoint.hostname!=='127.0.0.1'||endpoint.protocol!=='http:')throw new Error('loopback endpoint required');
const send=message=>process.stdout.write(JSON.stringify(message)+'\n');
for await(const line of createInterface({input:process.stdin,crlfDelay:Infinity})){
 if(line.length>131072)continue;
 let message;try{message=JSON.parse(line);}catch{continue;}
 if(message.id===undefined)continue;
 try{
  let result;
  switch(message.method){
   case 'initialize':result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'agent-bridge-tools',version:'1.0.0'}};break;
   case 'ping':result={};break;
   case 'tools/list':result={tools:toolDefinitions};break;
   case 'tools/call':{
    const response=await fetch(url,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(message.params),signal:AbortSignal.timeout(10000)});
    const body=await response.json();result={content:[{type:'text',text:JSON.stringify(response.ok?body.result:{error:body.error})}],isError:!response.ok};break;
   }
   default:send({jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Method not supported'}});continue;
  }
  send({jsonrpc:'2.0',id:message.id,result});
 }catch(error){send({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:error.message}});}
}
