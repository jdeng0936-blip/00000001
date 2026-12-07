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
// 多方案比较（docs/design-options.md）：引擎写的比较文字、web/compare.js 的字符串里不能有排名、推荐、通过率一类的说法。
// 先去掉否定的说法（“平台不推荐某一家”“不是推荐”“不说‘最适合你’”），和 validate 的 CLAIM_NEG 一样的思路。
const RANKWORDS = /最适合|推荐|首选|最好的选择|更适合你|最优|通过率|成功率|获批率|概率|几成把握|性价比最高|最划算|最佳|最省钱的|最快的|最稳|首推|最值得/;
const RANK_NEG = /(?:不|不是|不会|不说|不写|不作|不做|并非|没有)[^，。；、]{0,3}(?:“|‘)?(?:推荐|最适合你?|首选)(?:”|’)?/g;
function rankText(text) { return String(text).replace(RANK_NEG, ''); }
function assertNoRank(text, where) { assert.doesNotMatch(rankText(text), RANKWORDS, (where || '') + ' 有排名或推荐的说法：' + text); }
module.exports = { JUDGE, assertNoJudgment, RANKWORDS, assertNoRank, rankText };
