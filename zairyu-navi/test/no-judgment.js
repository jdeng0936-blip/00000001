// 测试用：引擎写出来的句子里不能有“能不能批”的结论（路线图、离目标还差什么、这一年；以后的缴费记录、永驻时间线也用它）。
// 只查引擎自己写的句子（mine、lead、why、earliestText、lines 等），不查引用的资料原文（dataText、data）：
// 资料里有“大约从到期日前3个月起可以申请”“在一定条件下”这类原话。“不是能否获批的判断”这类否定说法不算。
const assert = require('node:assert/strict');
const forms = require('../src/forms');
const JUDGE = /能批|(?<!能否|是否)获批|你(现在)?(就)?可以申请|就能(拿|申请)|一定(能|会|可以)|你(已经)?符合|满足条件了|你够了|没问题|会被(批|拒)|够条件|达标了|已满足/;
function assertNoJudgment(text, where) {
  assert.doesNotMatch(String(text), JUDGE, (where || '') + '：' + text);
  assert.equal(forms.hasApprovalPromise(String(text)), false, (where || '') + ' 有获批承诺：' + text);
}
module.exports = { JUDGE, assertNoJudgment };
