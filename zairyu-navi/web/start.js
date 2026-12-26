/* 在留导航 网页端：开始的四个问题（#start）和“目标”页（#goal 我的路线图）的显示。
   只收集用户的回答、显示服务器算好的结果（GET /roadmap）；路线、日期、哪条路适用都由服务器算，这里不内嵌规则。
   只问类别和用户自己的条件：不问家人的姓名、日期、年龄和证件（结婚日期除外，日本人或永住者配偶的路线要用）。
   用到 index.js 里的全局函数（P、save、el、$、toast、announce），index.js 在这个文件之后加载，函数在用户操作时才调用。 */
(function(){
  // 在留卡上「在留資格」一栏印的日文，和页面上的中文名对照（看卡片就能选对）
  var STATUS_OPTS=[["student","留学（留学）"],["work","技术·人文知识·国际业务（技術・人文知識・国際業務）"],["hsp","高度专门职（高度専門職）"],["family","家族滞在（家族滞在）"],["spouse","日本人或永住者的配偶（日本人の配偶者等／永住者の配偶者等）"],["ssw","特定技能（特定技能）"],["biz","经营·管理（経営・管理）"],["pr","永住者（永住者）"],["short","短期滞在、旅游签（短期滞在）"]];
  var GOALS=[["pr","永住","不换国籍，长期住在日本"],["nat","入籍","取得日本国籍"],["work","长期在日本工作","先一直工作下去，以后再定"],["return","几年后回国","在日本待一段时间再回中国"],["undecided","还没想好","先看几条路的对比"]];
  var SPOUSE=[["none","单身"],["jp","配偶是日本人"],["pr","配偶是永住者"],["cn_jp","配偶是中国人，也在日本"],["cn_cn","配偶是中国人，在中国"],["na","不想说"]];
  var KIDS=[["none","没有孩子"],["jp","孩子在日本"],["cn","孩子在中国"],["both","日本和中国都有"]];
  var PARENTS=[["yes","想接父母来日本"],["no","不打算"],["maybe","还没想好"]];
  var JOB_OPTS=[["company","在公司上班"],["own","自己经营"],["none","现在没有工作"],["cn","在中国工作"]];
  // 积分规划用的取值（和“选方案 · 高度人才积分规划”的选项一样）
  var EDU=[["","不填"],["0","高中或专门士"],["10","大专、本科"],["20","硕士或专门职博士"],["25","MBA等经营管理专门职学位"],["30","博士"]];
  var JP=[["","不填"],["n1","JLPT N1"],["n2","JLPT N2"],["n3","JLPT N3"],["low","N4 以下或没考过"]];
  var EXP=[["","不填"],["0","不到3年"],["3","3至4年"],["5","5至6年"],["7","7至9年"],["10","10年以上"]];
  // 你最看重什么（多选，按选的先后排）：只用来排列几种做法的比较，不是推荐（键和 validate.PRIORITY_KEYS 一致）
  var PRIO=[["cost","省钱"],["fast","快"],["easy","省事"],["safe","稳妥可靠"],["family","家人"],["jp","日语压力小"],["flex","灵活可回头"],["other","其他"]];
  var STEPS=4,step=0,built=false;
  // box 是一个 fieldset；勾选的先后就是重点的先后，下面一行（读屏也听得到）写出现在的顺序。onchg：改了以后（“我的情况”里是保存）
  function prio(box,id,onchg){
    box.textContent="";box.appendChild(el("legend",null,"你最看重什么（可多选，按选的先后排，不选也可以）"));
    var cur=Array.isArray(P.priorities)?P.priorities.slice():[],say=el("p","lead");say.id=id+"-order";say.setAttribute("aria-live","polite");
    function upd(){say.textContent=cur.length?cur.map(function(k,n){return "第"+(n+1)+"："+PRIO.filter(function(x){return x[0]===k})[0][1]}).join("，"):"还没选（不选也可以；选了以后，几种做法的比较按你选的重点排）"}
    PRIO.forEach(function(x){var l=el("label","check"),i=el("input");i.type="checkbox";i.id=id+"-"+x[0];i.checked=cur.indexOf(x[0])>=0;l.htmlFor=i.id;l.appendChild(i);l.appendChild(document.createTextNode(x[1]));
      i.onchange=function(){var k=cur.indexOf(x[0]);if(i.checked&&k<0)cur.push(x[0]);else if(!i.checked&&k>=0)cur.splice(k,1);P.priorities=cur.slice();upd();if(onchg)onchg()};box.appendChild(l)});
    box.appendChild(say);upd();
  }
  function clone(x){return JSON.parse(JSON.stringify(x))}
  function radios(fs,name,list,cur,onchg){
    list.forEach(function(o){var l=el("label","check"),r=el("input");r.type="radio";r.name=name;r.value=o[0];r.id=name+"-"+o[0];r.checked=cur===o[0];r.onchange=function(){if(r.checked&&onchg)onchg(o[0])};l.htmlFor=r.id;l.appendChild(r);l.appendChild(document.createTextNode(o[1]+(o[2]?"：“"+o[2]+"”":"")));fs.appendChild(l)});
  }
  function picked(name){var r=document.querySelector('input[name="'+name+'"]:checked');return r?r.value:""}
  function select(id,label,list,cur){var l=el("label",null,label);l.htmlFor=id;var s=el("select");s.id=id;list.forEach(function(o){var e=el("option",null,o[1]);e.value=o[0];s.appendChild(e)});s.value=cur==null?"":cur;l.appendChild(s);return l}
  function dateIn(id,label,cur){var l=el("label",null,label);l.htmlFor=id;var i=el("input");i.type="date";i.id=id;i.value=cur||"";l.appendChild(i);return l}
  function numIn(id,label,cur){var l=el("label",null,label);l.htmlFor=id;var i=el("input");i.type="text";i.id=id;i.setAttribute("inputmode","numeric");i.value=cur==null?"":cur;l.appendChild(i);return l}
  function fieldset(n,title,lead){var fs=el("fieldset","st-step");fs.id="st-"+n;var lg=el("legend"),h=el("h2",null,title);h.id="st-h-"+n;h.tabIndex=-1;lg.appendChild(h);fs.appendChild(lg);if(lead)fs.appendChild(el("p","lead",lead));return fs}
  function buttons(fs,n,last){
    var row=el("div","row");
    var nx=el("button","act",last?"看我的路线图":"下一步");nx.type="button";nx.id="st-next-"+n;nx.onclick=function(){next(n,true)};
    var sk=el("button","ghost","先跳过");sk.type="button";sk.id="st-skip-"+n;sk.onclick=function(){next(n,false)};
    row.appendChild(nx);row.appendChild(sk);
    // 第一步另有“全部跳过”：“先跳过”在每一步都只跳过这一个问题
    if(n===0){var all=el("button","ghost","全部跳过，以后再答");all.type="button";all.id="st-skipall";all.onclick=skipAll;row.appendChild(all)}
    fs.appendChild(row);
  }
  function say(t){var m=$("st-msg");if(m)m.textContent=t}
  // 把这一步的回答写进 P（不合要求时返回说明，不保存）
  function collect(n){
    if(n===0){
      var w=picked("st-where");
      if(w==="cn"){P.status="none"}
      else if(w==="jp"){
        P.status=$("st-status").value;
        ["entry","addr","exp","arrive","work"].forEach(function(k){var i=$("st-"+k);if(i)P[k]=i.value||""});
        if(!P.arrive&&P.entry)P.arrive=P.entry;
      }
    }else if(n===1){
      var g=picked("st-goal");if(g){P.lifeGoal=g;P.pr=g==="pr"}
      P.goalYears=g==="return"?$("st-years").value:"";
    }else if(n===2){
      P.spouseKind=picked("st-spouse");P.kids=picked("st-kids");P.parents=picked("st-parents");
      P.married=(P.spouseKind==="jp"||P.spouseKind==="pr")?($("st-married").value||""):P.married;
    }else if(n===3){
      var c={},age=$("st-age").value.trim(),inc=$("st-inc").value.trim();
      if(age&&!(/^\d{1,2}$/.test(age)&&+age>=15&&+age<=80))return "年龄请填 15 至 80 的整数，或者空着";
      if(inc&&!(/^\d{1,4}$/.test(inc)&&+inc<=5000))return "年收请填 0 至 5000 的整数（单位：万日元），或者空着";
      var edu=$("st-edu").value,jp=$("st-jp").value,exp=$("st-pexp").value;
      if(edu)c.pEdu=edu;if(exp)c.pExp=exp;if(age)c.pAge=String(+age);if(inc)c.pInc=String(+inc);
      if(jp){P.jp=jp;c.pJp=jp==="n1"||jp==="n2"?jp:"none"}
      var sorted={};Object.keys(c).sort().forEach(function(k){sorted[k]=c[k]});P.cond=sorted;
      P.job=picked("st-job");
      var ins=picked("st-ins");if(ins&&ins!=="unknown"){P.insBy={yes:"company",no:"self"}[ins]||ins;P.ins=P.insBy==="company"}
      // 缴费记录的“年金和医保是公司从工资扣吗”按这里的回答预先选好（答“不清楚”的不选）
      try{if(ins==="yes"||ins==="no")localStorage.setItem("zairyu-ins-answer",ins);else if(ins)localStorage.removeItem("zairyu-ins-answer")}catch(e){}
      if(age){var a=+age;P.age=a>=20&&a<=59}
    }
    return "";
  }
  function skipAll(){P.setup="skipped";save();location.hash="#route";toast("已跳过。以后可以在“我的情况”里重新回答")}
  function next(n,keep){
    if(keep){var bad=collect(n);if(bad){say(bad);return}}
    say("");
    if(n===STEPS-1){P.setup="done";save();bind();location.hash="#goal";toast("已保存。路线图按你的回答排好了");return}
    save();step=n+1;draw();var h=$("st-h-"+step);if(h)h.focus();
  }
  function build(){
    var box=$("st-form");box.textContent="";
    var f0=fieldset(0,"你现在在哪里","按你现在的情况排出要办的事和期限。");
    var whereNow=P.status==="none"?"cn":P.status?"jp":"";
    var wrap=el("div");wrap.id="st-injp";
    radios(f0,"st-where",[["cn","在中国，还没来日本"],["jp","已经在日本"]],whereNow,function(v){wrap.hidden=v!=="jp"});
    var st=select("st-status","现在的在留资格（看在留卡上「在留資格」一栏）",STATUS_OPTS,P.status&&P.status!=="none"?P.status:"work");wrap.appendChild(st);
    wrap.appendChild(dateIn("st-entry","入境日（这次来日本那天）",P.entry));
    wrap.appendChild(dateIn("st-addr","定下住所的日期（搬进现在住处那天）",P.addr));
    wrap.appendChild(dateIn("st-exp","在留期限（在留卡上的「在留期間（満了日）」）",P.exp));
    wrap.appendChild(dateIn("st-arrive","从哪天开始在日本连续住（不填就按入境日）",P.arrive));
    var wkL=dateIn("st-work","开始持有工作类签证（就劳资格）的日期（第一次以工作类签证入境的就是入境日；可以不填）",P.work);wrap.appendChild(wkL);
    // 工作类签证（技人国、高度专门职、经营·管理）还没填这一栏时，按入境日先填上，用户可以改
    wrap.querySelector("#st-entry").addEventListener("change",function(){var w=wkL.querySelector("input"),en=this.value,sv=$("st-status")?$("st-status").value:"";if(!w.value&&en&&["work","hsp","biz"].indexOf(sv)>=0){w.value=en;say("已按入境日先填了“开始持有工作类签证的日期”，不对的话可以改")}});
    wrap.hidden=whereNow!=="jp";f0.appendChild(wrap);
    // 不想一栏栏填：用一句话告诉助手（助手用 update_profile 记下，记了什么会在对话里写出来）
    var qa=el("button","ghost","用一句话告诉助手你的情况");qa.type="button";qa.id="st-ai";qa.onclick=function(){if(window.askExample)askExample("我是（什么）签证，（哪年哪月哪日）来日本，在留期限到（哪年哪月哪日），以后想（拿永住、回国…），最看重（省钱、快…）")};f0.appendChild(qa);
    buttons(f0,0);box.appendChild(f0);

    var f1=fieldset(1,"你的长期打算","选一个最接近的就行，以后可以改。这里只是整理资料的方向，不是对能否获批的判断。");
    var yrs=el("div");yrs.id="st-yrs";
    radios(f1,"st-goal",GOALS,P.lifeGoal||(P.pr?"pr":""),function(v){yrs.hidden=v!=="return"});
    yrs.appendChild(select("st-years","大概几年后回国",[["","还不确定"],["1-3","1到3年后"],["3-5","3到5年后"],["5+","5年以后"]],P.goalYears));
    yrs.hidden=(P.lifeGoal||"")!=="return";f1.appendChild(yrs);
    var pr=el("fieldset","st-sub");pr.id="st-prio";prio(pr,"sp");f1.appendChild(pr);
    buttons(f1,1);box.appendChild(f1);

    var f2=fieldset(2,"家庭","只问类别，不问家人的姓名和证件。");
    var sp=el("fieldset","st-sub"),spl=el("legend",null,"配偶");sp.appendChild(spl);
    var mar=el("div");mar.id="st-mar";
    radios(sp,"st-spouse",SPOUSE,P.spouseKind,function(v){mar.hidden=!(v==="jp"||v==="pr")});
    mar.appendChild(dateIn("st-married","结婚日期（配偶是日本人或永住者时，永住的配偶路线要用）",P.married));
    mar.hidden=!(P.spouseKind==="jp"||P.spouseKind==="pr");sp.appendChild(mar);f2.appendChild(sp);
    var kd=el("fieldset","st-sub");kd.appendChild(el("legend",null,"孩子"));radios(kd,"st-kids",KIDS,P.kids);f2.appendChild(kd);
    var pa=el("fieldset","st-sub");pa.appendChild(el("legend",null,"父母"));radios(pa,"st-parents",PARENTS,P.parents);f2.appendChild(pa);
    buttons(f2,2);box.appendChild(f2);

    var f3=fieldset(3,"条件（都可以不填）","用来算高度人才积分和路线；只存在你的账号里，可以随时改或删除。");
    var c=P.cond||{};
    f3.appendChild(select("st-edu","最高学历",EDU,c.pEdu));
    f3.appendChild(select("st-jp","日语",JP,P.jp));
    var jb=el("fieldset","st-sub");jb.appendChild(el("legend",null,"工作"));radios(jb,"st-job",JOB_OPTS,P.job);f3.appendChild(jb);
    var ins=el("fieldset","st-sub");ins.appendChild(el("legend",null,"公司给你上社保吗（厚生年金和公司的健康保险）"));radios(ins,"st-ins",[["yes","上了"],["no","没有，自己加入国保和国民年金"],["spouse","没有，由配偶的公司保险扶养（配偶加入了厚生年金）"],["family","没有，由父母、子女等家人的公司健康保险扶养"],["unknown","不清楚"]],"");f3.appendChild(ins);
    f3.appendChild(numIn("st-inc","年收（万日元，税前）",c.pInc));
    f3.appendChild(numIn("st-age","年龄（岁）",c.pAge));
    f3.appendChild(select("st-pexp","和工作相关的工作年数",EXP,c.pExp));
    buttons(f3,3,true);box.appendChild(f3);
    built=true;
  }
  function draw(){
    if(!$("st-form"))return;
    if(!built)build();
    for(var i=0;i<STEPS;i++){var f=$("st-"+i);if(f)f.hidden=i!==step}
    $("st-count").textContent="第 "+(step+1)+" 步，共 "+STEPS+" 步";
  }
  // 重新回答：从第一步开始，按现在的资料预先选好
  function restart(){built=false;step=0;draw()}

  /* ---------- 目标：我的路线图（数据来自 GET /roadmap） ---------- */
  // 点任务编号：打开闯关页并把焦点和画面移到这个任务的详情（index.js 的 openNode）
  function openIt(id){if(window.openNode)openNode(id);else{window.SEL=id;if(window.renderRoute)renderRoute()}}
  function tagSpan(ok,text){return el("span","tag"+(ok?" ok":""),text)}
  function dataLine(box,label,text,node,verified){
    var p=el("p","gl-line");p.appendChild(el("b",null,label+"："));p.appendChild(document.createTextNode(text));
    if(node){var a=el("a","gl-node","看 "+node);a.href="#route";a.setAttribute("data-node",node);a.onclick=function(){openIt(node)};p.appendChild(a)}
    if(verified===false)p.appendChild(tagSpan(false,"待核实"));
    box.appendChild(p);
  }
  function nodeList(title,list){
    var sec=el("div","gl-nodes");sec.appendChild(el("h3",null,title));var ul=el("ul","rem");
    list.forEach(function(n){var li=el("li"),sp=el("span");
      if(!n.id){sp.appendChild(el("b",null,n.title+"　"));sp.appendChild(document.createTextNode(n.text||"资料整理中"));li.appendChild(sp);ul.appendChild(li);return}
      var a=el("a",null,n.id+" "+n.title);a.href="#route";a.onclick=function(){openIt(n.id)};sp.appendChild(a);
      var st={todo:"待办",done:"已标记完成",locked:"未解锁",na:"不适用",ref:"遇到时看"}[n.state]||"";if(st)sp.appendChild(el("span","tag info",st));
      if(n.pending)sp.appendChild(el("span","tag","资料整理中"));
      if(n.review)sp.appendChild(el("span","badge review",n.review.text));
      li.appendChild(sp);ul.appendChild(li)});
    sec.appendChild(ul);return sec;
  }
  // 点了才读比较（index.js 的 openCompare）；比较画在按钮下面
  function cmpBtn(box,id,text,kind){var w=el("div"),b=el("button","ghost",text);b.type="button";b.id=id;w.appendChild(b);var out=el("div");w.appendChild(out);b.onclick=function(){if(window.openCompare)openCompare(out,kind,"")};box.appendChild(w)}
  function drawGoal(R,opts){
    var box=$("gl-body");if(!box)return;box.textContent="";
    if(!R){box.appendChild(el("p","lead","正在读取你的路线图…"));return}
    $("gl-lead").textContent=R.lead;
    if(R.paths&&R.paths.length){
      box.appendChild(el("h3",null,"到永住的几条路"));
      var cards=el("div","cards");
      R.paths.forEach(function(x){var c=el("div","card gl-path"+(x.applies==="current"?" best":""));c.setAttribute("data-path",x.key);
        if(x.applies==="current")c.appendChild(el("span","tag info","和你现在的身份对应"));
        c.appendChild(el("h4",null,x.title));
        dataLine(c,"资料写的条件",x.dataText,x.dataNode,x.dataVerified);
        dataLine(c,"你记录的情况",x.mine.replace(/^你记录的：/,""));
        if(x.earliestText)c.appendChild(el("p","gl-when",x.earliestText));else if(x.why)c.appendChild(el("small",null,x.why));
        cards.appendChild(c)});
      box.appendChild(cards);
      cmpBtn(box,"gl-cmp-pr","并排比较这几条路","pr-paths");
    }
    if(R.holdOrSwitch){var hs=el("p","lead");hs.appendChild(el("b",null,"现在的身份和到永住的年数："));hs.appendChild(document.createTextNode(R.holdOrSwitch.text));box.appendChild(hs);cmpBtn(box,"gl-cmp-route","并排看各种在留资格到永住的资料","route")}
    // 日语考试：比较、日程、成绩（web/exams.js）
    if(R.exams){var xp=el("p","lead");xp.appendChild(document.createTextNode(R.exams.text+(R.exams.latest?"（你记录的："+R.exams.latest.text+"）":"")+"："));var xa=el("a",null,"去日语考试页");xa.href="#exams";xa.id="gl-exams-link";xp.appendChild(xa);box.appendChild(xp)}
    if(R.keep&&R.keep.length){
      box.appendChild(el("h3",null,"每年要守住的"));var ul=el("ul","rem");
      R.keep.forEach(function(k){var li=el("li"),d=el("div");d.appendChild(el("b",null,k.title));dataLine(d,"资料写的",k.dataText,k.dataNode,k.dataVerified);dataLine(d,"你记录的",k.mine.replace(/^你记录的：/,""));li.appendChild(d);
        // 缴费：逐期记在“缴费记录”里
        if(k.href==="#ledger"){var a=el("a",null,"去缴费记录");a.href="#ledger";a.id="gl-ledger-link";li.appendChild(a)}
        ul.appendChild(li)});
      box.appendChild(ul);
    }
    if(R.facts&&R.facts.length){
      box.appendChild(el("h3",null,"资料写的要点"));var fl=el("ul","rem");
      R.facts.forEach(function(f){var li=el("li"),d=el("div");dataLine(d,f.key,f.text,f.node,f.verified);
        // 资料整理中的只给概要和官方链接
        (f.links||[]).forEach(function(x){if(!/^https:\/\//.test(x[1]))return;var a=el("a","src-link",x[0]);a.href=x[1];a.target="_blank";a.rel="noopener";d.appendChild(a)});
        li.appendChild(d);fl.appendChild(li)});box.appendChild(fl);
    }
    // 还没想好：四个打算并排比较（按你选的重点排）；旧的对比表在比较读不出来时还在
    if(R.compareKind==="goals"&&window.openCompare){var gb=el("div");gb.id="gl-cmp-goals";box.appendChild(gb);openCompare(gb,"goals","")}
    else if(R.compare){
      box.appendChild(el("h3",null,"几条路的对比（只列资料写的条件）"));
      R.compare.rows.forEach(function(r){
        var tw=el("div","tw"),tb=el("table","gl-cmp"),cap=el("caption",null,r.topic);tb.appendChild(cap);
        var th=el("thead"),hr=el("tr");hr.appendChild(el("th",null,"打算"));hr.appendChild(el("th",null,"资料写的主要条件"));hr.appendChild(el("th",null,"官方链接"));th.appendChild(hr);tb.appendChild(th);
        var bd=el("tbody");
        r.cells.forEach(function(c){var tr=el("tr");tr.appendChild(el("th",null,c.label));var td=el("td",null,c.text);if(c.node)td.appendChild(el("span","tag info",c.node));tr.appendChild(td);
          var tl=el("td");(c.links||[]).forEach(function(x){if(!/^https:\/\//.test(x[1]))return;var a=el("a","src-link",x[0]);a.href=x[1];a.target="_blank";a.rel="noopener";tl.appendChild(a)});tr.appendChild(tl);bd.appendChild(tr)});
        tb.appendChild(bd);tw.appendChild(tb);box.appendChild(tw);
      });
      box.appendChild(el("p","lead",R.compare.note));
    }
    if(R.nodes&&R.nodes.length)box.appendChild(nodeList("和这个打算有关的任务",R.nodes));
    if(R.common&&R.common.length)box.appendChild(nodeList("不管打算怎样都要办的",R.common));
    var ft=el("p","notice gl-disc");ft.id="gl-disc";ft.textContent=R.disclaimer;box.appendChild(ft);
    var row=el("div","row"),b=el("button","ghost","找行政书士问个别情况");b.type="button";b.id="gl-ask";b.onclick=function(){if(opts&&opts.ask)opts.ask()};row.appendChild(b);
    if(R.goal&&R.compareKind!=="goals")cmpBtn(box,"gl-cmp-goals","和其他打算比一比","goals");
    var re=el("button","ghost","重新回答开始的问题");re.type="button";re.id="gl-restart";re.onclick=function(){restart();location.hash="#start"};row.appendChild(re);
    box.appendChild(row);
  }
  window.ZStart={draw:draw,restart:restart,drawGoal:drawGoal,prio:prio};
})();
