import {test} from 'node:test';
import assert from 'node:assert/strict';
import {contextPack} from '../src/context-pack.mjs';
test('context includes direct dependencies only and enforces Unicode content budget',()=>{
 const kernel={db:{prepare:()=>({all:()=>[{dependency:'a'},{dependency:'b'}]})},tasks:()=>[{id:'a',state:'succeeded',result:'😀'.repeat(70)},{id:'b',state:'succeeded',result:'b'.repeat(70)},{id:'unrelated',state:'succeeded',result:'secret unrelated output'}]};
 const pack=contextPack(kernel,'run','review',100);
 assert.equal(pack.budget.used,100);assert.equal(Array.from(pack.inputs[0].result).length,70);assert.equal(pack.inputs[1].result.length,30);assert.deepEqual(pack.omitted,['b']);assert.equal(JSON.stringify(pack).includes('secret unrelated'),false);
});
