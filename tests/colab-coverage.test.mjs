import assert from "node:assert/strict";
import fs from "node:fs";
import cp from "node:child_process";
import { test } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { MAX_BATCH_SESSIONS, runDailyColabBatch } from "../extensions/xiegent-memory/colab-batch.ts";
test("capped sessions and partial failures are judged on the next day without replaying successes", async () => {
	const root=path.resolve("/__AUDIT_BATCH__");
	const inRoot=p=>{
		const relative=path.relative(root,p);
		return relative!==".."&&!relative.startsWith(`..${path.sep}`)&&!path.isAbsolute(relative);
	};
	const dirs={memory:path.join(root,"memory"), work:path.join(root,"work"), sessions:path.join(root,"session")};
	const stateFile=path.join(root,"state.json"), proposalsFile=path.join(root,"proposals.json"), lockFile=path.join(root,"lock"), seenFile=path.join(root,"seen.json");
	const start=Date.parse("2026-12-15T12:00:00Z");
	const fileNames=Array.from({length:MAX_BATCH_SESSIONS+2},(_,i)=>`2026-12-15-${i}.jsonl`);
	const files=new Map(fileNames.map((n,i)=>[path.join(dirs.sessions,n),{text:JSON.stringify({type:"message",message:{role:"user",content:`synthetic item ${i}`}}),mtimeMs:start-60_000}]));
	const missing=p=>Object.assign(new Error(String(p)),{code:"ENOENT"});
	const fsOld={}, oldExec=cp.execFileSync, oldNative=fs.realpathSync.native;
	let armed=false;
	function mock(k,v){fsOld[k]=fs[k];fs[k]=v;}
	mock("readdirSync",(d,opt)=>{if(d===dirs.sessions)return opt?.withFileTypes?fileNames.map(name=>({name,isDirectory:()=>false})):fileNames;throw missing(d);});
	mock("lstatSync",(p,opt)=>{if(opt?.throwIfNoEntry===false)return undefined;throw missing(p);});
	mock("statSync",p=>{const f=files.get(p);if(!f)throw missing(p);return {isFile:()=>true,size:f.text.length,mtimeMs:f.mtimeMs};});
	mock("mkdirSync",p=>assert.ok(inRoot(p)));
	mock("readFileSync",p=>{const f=files.get(p);if(!f)throw missing(p);return f.text;});
	mock("writeFileSync",(p,text)=>{assert.ok(inRoot(p));files.set(p,{text,mtimeMs:start});});
	mock("renameSync",(src,dst)=>{assert.ok(files.has(src)&&inRoot(dst));files.set(dst,files.get(src));files.delete(src);});
	mock("openSync",(p,flags)=>{assert.equal(p,lockFile);assert.equal(flags,"wx");assert.equal(armed,false);armed=true;return 90;});
	mock("writeSync",fd=>assert.equal(fd,90));
	mock("closeSync",fd=>assert.equal(fd,90));
	mock("unlinkSync",p=>{assert.equal(p,lockFile);assert.equal(armed,true);armed=false;});
	cp.execFileSync=(bin,args)=>{assert.equal(bin,"git");throw missing(args[1]);};
	fs.realpathSync.native=p=>p;
	syncBuiltinESMExports();
	try {
	 let now=start;
	 const called=[];
	 const client={
	   postEmbeddings:()=>{throw new Error("should not need embeddings in the fixture");},
	   postJudge:async req=>{
	     const t=req.state.text; called.push(t);
	     if (now===start&&t==="synthetic item 1")return {ok:false,reason:"mock network unavailable"};
	     return {ok:true,body:{answers:{retro:{type:"noul",noul:0.1}}}};
	   }
	 };
	 const opts={memoryHome:dirs.memory,sessionsRoot:dirs.sessions,cwd:dirs.work,stateFile,proposalsFile,lockFile,seenFile,client,now:()=>now};
	 const first=await runDailyColabBatch(opts);
	 const firstCalls=called.splice(0);
	 const firstState=JSON.parse(files.get(stateFile).text);
	 now+=86_400_000;
	 const next=await runDailyColabBatch(opts);
	 assert.equal(first.ran,true);
	 assert.equal(first.retroOk,false,"cap or failure keeps the retro stage partial");
	 assert.equal(firstCalls.length,MAX_BATCH_SESSIONS);
	 assert.ok(firstCalls.includes("synthetic item 1"), "a failed item was attempted");
	 assert.equal(called.length,3,"retry one failed and process two capped sessions");
	 assert.ok(called.includes("synthetic item 1"),"failed item must retry even behind the watermark");
	 assert.deepEqual(new Set([...firstCalls,...called]),new Set(fileNames.map((_,i)=>`synthetic item ${i}`)));
	 assert.equal(next.ran,true);
	 assert.equal(next.retroOk,true);
	 assert.ok(firstState.lastProcessedAt < start,"do not jump over capped items");
	 now+=86_400_000;
	 called.length=0;
	 await runDailyColabBatch(opts);
	 assert.equal(called.length,0,"do not keep successful sessions in retry");

	} finally {
	 Object.assign(fs,fsOld); cp.execFileSync=oldExec; fs.realpathSync.native=oldNative; syncBuiltinESMExports();
	}

});
