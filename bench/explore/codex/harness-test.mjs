// Entirely synthetic transcripts and outcomes. No model or retrieval calls.
import assert from "node:assert/strict";
import { design, parse, sessionArgs, limited, rowFields } from "./codex.mjs";
import { blind, prompt, validate } from "./grade.mjs";
import { median, interval, gate, report } from "./report.mjs";

const anonymized = prompt({ question:"Where?", requiredFacts:["At the top."], requiredFunctions:[] }, "Codex used rg and akasha_explore.");
assert(!/\barms?\b|akasha|codex|\brg\b|mcp__/i.test(anonymized));
assert(anonymized.includes("A wrong line number is not materially false"));
assert(anonymized.includes("every required fact"));
const pin = { cli: "fixture", id: "mock", model: "mock", effort: "medium" };
const fields = rowFields({ id: "question-id", question: "Where?" }, pin);
assert.equal(fields.id, "question-id");
assert.equal(fields.model, pin.model);
assert(!("question" in fields));
const a = sessionArgs(pin,"A",false), b = sessionArgs(pin,"B",false);
assert.deepEqual(a,[...b.slice(0,-3),"-"]);
assert.deepEqual(b.slice(-3),["-p","b","-"]);
assert.deepEqual(a,sessionArgs(pin,"A",true).filter(s => !["--output-schema","/opt/grade-schema.json"].includes(s)));
for (const flag of ["exec","--json","--ephemeral","--no-subagents","--no-read-memories","read-only","disabled"]) assert(a.includes(flag));
const call = { id:"call", type:"mcp_tool_call", server:"akasha", tool:"akasha_explore" };
const text = [
  {type:"thread.started"},
  {type:"item.started",item:call},
  {type:"item.completed",item:{...call,status:"completed",result:{content:[{text:"## a.ts\n1\tconst a = 4"}]}}},
  {type:"item.completed",item:{id:"command",type:"command_execution"}},
  {type:"item.completed",item:{id:"answer",type:"agent_message",text:"Final."}},
  {type:"turn.completed",usage:{input_tokens:1000,cached_input_tokens:850,output_tokens:140}}
].map(e => JSON.stringify(e)).join("\n");
const row = parse(text);
assert.equal(row.toolCalls,2);
assert.equal(row.exploreFilesShown,1);
assert.equal(row.akashaErrors,0);
assert.equal(row.answer,"Final.");
assert.equal(row.shellAfterExplore,true);
assert.equal(row.tokens.total,1140);
assert.equal(parse(text.replace('"completed"', '"failed"')).akashaErrors,1);
assert.equal(parse("").tokens.total,null);
assert(limited("You've hit your usage limit."));
assert(!/akasha|codex|mcp__|rg|grep/i.test(blind("mcp__akasha__akasha_explore akasha_explore Akasha Codex rg grep")));
const grade = {correct:true, facts:[{fact:1,present:true,quote:"x"}], false_statements:[]};
assert(validate(grade,1).correct);
assert.equal(validate(grade,2),null);
assert.equal(validate({...grade,facts:[...grade.facts,...grade.facts]},2),null);
assert.equal(validate({...grade,false_statements:[{statement:"x",evidence:"a.ts:1"}]},1),null);
assert.equal(median([2,10,9,7]),8);
assert.equal(median([null,5]),null);
assert.deepEqual(interval([2,2,2]),[2,2]);
const run = (j,t) => ({...rowFields(j,pin), valid:true,status:"ok",tokens:{input:t-20,cachedInput:5,output:20,total:t},
  toolCalls:j.arm==="B"?4:8, akashaCalls:j.arm==="B"?1:0, akashaErrors:0, exploreCalls:j.arm==="B"?1:0,filesOpened:5,seconds:16});
const pilot = design("pilot").map(j => run(j,j.arm==="A"?100:80));
const grades = list => list.map(j => ({key:j.key,correct:true}));
const all = grades(pilot);
assert.equal(pilot.length,60);
assert.throws(()=>report("pilot",pilot,all.slice(1),pin));
assert.throws(()=>report("pilot",[...pilot,pilot[0]],all,pin));
const p = report("pilot",pilot,all,pin);
assert(p.passed);
const x = pilot.findIndex(r=>r.arm==="B");
pilot[x].status="failed"; all[x].correct=false;
const loss = report("pilot",pilot,all,pin);
assert(!loss.passed && loss.main.correct.B.of===30 && loss.main.correct.B.right===29);
const full = design("full").map(j => run(j,j.arm==="A"?100:j.id.startsWith("rustical-")?400:80));
const f = report("full",full,grades(full),pin);
assert.equal(full.length,240);
assert.equal(f.main.perQuestion.length,25);
assert.equal(f.small.perQuestion.length,5);
assert.equal(f.main.change.tokens.median,-0.2);
assert.deepEqual(f.main.change.tokens.interval95,[-0.2,-0.2]);
assert.equal(f.small.change.tokens.median,3);
assert.equal(f.claimCase,1);
f.main.change.tokens.interval95=[-0.2,0.01];
assert.equal(gate("full",f.main).claimCase,2);
f.main.change.toolCalls.interval95=[-0.5,0];
assert.equal(gate("full",f.main).claimCase,3);
assert(!gate("pilot",{...p.main,medians:{tokens:{a:77,b:77,change:0}}}).passed);
console.log("PASS mock transport, usage, masking, failures, gates, bootstrap and separate small split");
