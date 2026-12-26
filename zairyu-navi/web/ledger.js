/* 在留导航 网页端：缴费记录（#ledger）和永驻体检里的“从今天到最早时点”。
   每一期、期限、过了期限没有、永驻要看的计数都由服务器算（GET /ledger、/pr-timeline），这里不内嵌规则，只显示和收集用户自己的记录。
   不记金额，不能上传图片；“收据放在哪里”只写地方（服务器会拒绝账号、卡号这类号码，页面把服务器的说明原样显示，输入保留）。
   用到 index.js 里的全局函数（P、save、el、$、toast、announce、ymdText），index.js 在这个文件之后加载，函数在用户操作时才调用。 */
(function(){
  var H=null,V=null,OPEN=null,BF=null; // H：index.js 给的 api、uid、why、flush、openNode；V：GET /ledger 的结果；OPEN：正在填的那一期（"kind/period/paid|due"）
  var STATUS={paid:["已记缴纳","ok"],company:["公司代扣","ok"],exempt:["免除或猶予",""],none:["不用交",""],due:["还没到期","info"],overdue:["过了期限还没记录缴纳","bad"],unrecorded:["还没记录",""]};
  var METHOD=[["","不填"],["furikae","口座振替（从账户扣）"],["conbini","便利店"],["bank","银行窗口"],["card","信用卡"],["app","手机支付"],["window","区役所等窗口"],["other","其他"]];
  var KIND=[["pension","年金"],["health","医疗保险（国保或公司的）"],["jumin","住民税"]];
  function today(){return (window.VIEW&&VIEW.today)||new Date(Date.now()+324e5).toISOString().slice(0,10)}
  function tomorrow(){return new Date(Date.parse(today()+"T00:00:00Z")+864e5).toISOString().slice(0,10)}
  function say(id,t){var m=$(id);if(m)m.textContent=t||""}
  function btn(t,cls,k,fn){var b=el("button",cls||"ghost",t);b.type="button";if(k)b.setAttribute("data-k",k);b.onclick=fn;return b}
  function sel(id,label,list,cur){var l=el("label",null,label);l.htmlFor=id;var s=el("select");s.id=id;list.forEach(function(o){var e=el("option",null,o[1]);e.value=o[0];s.appendChild(e)});if(cur!=null)s.value=cur;l.appendChild(s);return l}
  function dateIn(id,label,cur,max){var l=el("label",null,label);l.htmlFor=id;var i=el("input");i.type="date";i.id=id;i.value=cur||"";if(max)i.max=max;l.appendChild(i);return l}
  function radios(fs,name,list,cur){list.forEach(function(o){var l=el("label","check"),r=el("input");r.type="radio";r.name=name;r.value=o[0];r.id=name+"-"+o[0];r.checked=cur===o[0];l.htmlFor=r.id;l.appendChild(r);l.appendChild(document.createTextNode(o[1]));fs.appendChild(l)})}
  function picked(name){var r=document.querySelector('input[name="'+name+'"]:checked');return r?r.value:""}
  function group(title,cls){var fs=el("fieldset","st-sub"+(cls?" "+cls:""));fs.appendChild(el("legend",null,title));return fs}
  // 记了、删了、补记了之后：缴费记录重读，路线、提醒、永驻体检也跟着重读（服务器按新的记录算）
  // （index.js 的 refresh 在缴费记录这一页开着时会顺带重读它，不重复读）
  function reload(){return H.refresh?Promise.resolve(H.refresh()):load()}
  function load(){
    if(!H||!H.uid())return Promise.resolve();
    var id=H.uid();say("lg-msg","正在读取…");
    return H.api("GET","/users/"+id+"/ledger").then(function(v){if(H.uid()!==id)return;V=v;say("lg-msg","");draw()}).catch(function(e){say("lg-msg","没有读出来："+H.why(e))});
  }
  function focusOn(k){var b=document.querySelector('[data-k="'+k+'"]');if(!b)return false;var d=b.closest("details");if(d)d.open=true;b.focus();return document.activeElement===b}
  // 收起表单：焦点回到打开它的按钮；保存以后那个按钮可能没有了，就去同一种的下一个“我交了”，再没有就去那一种的标题
  function shut(s,how){OPEN=null;draw();focusOn("lg-"+how+"-"+s.kind+"/"+s.period)||after(s.kind)}
  function after(kind){var sec=document.querySelector('.lg-kind[data-kind="'+kind+'"]');if(!sec)return;var b=sec.querySelector(':scope > ul [data-k^="lg-paid-"]')||sec.querySelector("h3");if(b.tagName==="H3")b.tabIndex=-1;b.focus()}
  function put(kind,period,body,msgId){
    return H.api("PUT","/users/"+H.uid()+"/ledger/"+kind+"/"+encodeURIComponent(period),body).then(function(){OPEN=null;toast("已记下");return reload()}).then(function(){after(kind)}).catch(function(e){say(msgId,H.why(e));throw e});
  }
  /* ---------- 三个问题（第一次，和之后点“改这三个回答”） ---------- */
  // 年金和医保：设置过缴费记录的，或开始的问题里已经答过（公司给你上社保：上了／没有）的，预先选好；答“不清楚”或没答的留空
  function insAnswer(){
    if(P.insBy)return P.insBy;
    var a="";try{a=localStorage.getItem("zairyu-ins-answer")||""}catch(e){}
    return P.ins===true?"company":a==="no"&&P.ins===false?"self":"";
  }
  var JUST=null; // 刚添加的那一期：在收起来的一组里也展开
  var EDIT=false,WANT=""; // WANT：从“我的情况”带过来的新回答（公司社保勾上、取消）； 设置过以后，点了“改这三个回答”
  var CITIES=[["osaka-shi","大阪市"],["osaka-other","大阪府的其他市町村"],["other","其他地方"]];
  var INS=[["company","公司从我的工资扣（厚生年金和公司的健康保险）"],["self","自己交国民年金和国民健康保险"],["spouse","由配偶扶养：配偶加入了厚生年金，两样都不用自己交"],["family","由父母、子女等家人的公司健康保险扶养：只自己交国民年金"]];
  var JUMIN=[["special","公司从工资扣（工资单上有“住民税”一栏）"],["normal","按缴款单自己交（6月前后寄来纳税通知书）"],["unknown","不知道"]];
  // 直接改这几项（不走整份同步）：带上版本号，另一台设备刚改过的话先读回最新的
  function patchP(b,msg,done){
    return (H.flush?H.flush():Promise.resolve(true)).then(function(){var v=H.version?H.version():null;if(v!=null)b.version=v;return H.api("PATCH","/users/"+H.uid()+"/profile",b)}).then(function(u){
      ["city","insBy","ins","jumin","ledgerOn","ledgerHist"].forEach(function(k){if(u[k]!==undefined)P[k]=u[k]});
      return H.pull?H.pull():null}).then(function(){return load()}).then(done).catch(function(e){
        if(e&&e.status===409&&H.pull)return Promise.resolve(H.pull()).then(function(){draw();say("lg-setup-msg","另一台设备刚改过，已经换成最新的回答。请再看一遍再保存。")});
        say(msg,"没有保存："+H.why(e))});
  }
  function setupCard(box){
    var c=el("div","card lg-setup");c.id="lg-setup-card";var ans0={city:P.city,insBy:insAnswer()===P.insBy?P.insBy:P.ins===true?"company":"",jumin:P.jumin};
    c.appendChild(el("h3",null,P.ledgerOn?"这三个问题的回答":"先回答三个问题"));
    c.appendChild(el("small",null,"按你的回答列出每一期。国民年金的期限全国一样；国保和住民税的纳期，资料里只有大阪市的，别的地方写“待核实”，你可以照缴款单自己填。"));
    var f1=group("住在哪个市");radios(f1,"lg-city",CITIES,P.city);c.appendChild(f1);
    var f2=group("你的年金和医保怎么交");radios(f2,"lg-ins",INS,WANT||insAnswer());c.appendChild(f2);
    var f3=group("住民税怎么交");radios(f3,"lg-jumin",JUMIN,P.jumin);c.appendChild(f3);
    // 改了以前答过的，才问是情况变了还是以前选错了；不猜日期
    var f4=group("和以前的回答不一样，是因为");f4.id="lg-whybox";radios(f4,"lg-why",[["from","情况变了（离职、入职、搬家等）：那天以前的期照原来的回答算"],["all","以前就是这样，当时选错了或不知道：以前的期也按新的回答算"]],"from");
    var fd=dateIn("lg-from","从哪天起变的（离职的填最后在职日的第二天；同时变了几项、日子不同的，分几次改）","",tomorrow());f4.appendChild(fd);c.appendChild(f4);
    function picks(){return {city:picked("lg-city"),insBy:picked("lg-ins"),jumin:picked("lg-jumin")}}
    function changed(){var b=picks();return ["city","insBy","jumin"].filter(function(k){return ans0[k]&&b[k]&&ans0[k]!==b[k]})}
    function show(){f4.hidden=!changed().length;fd.hidden=picked("lg-why")==="all"}
    c.addEventListener("change",show);
    var row=el("div","row");row.appendChild(btn("保存","act","lg-setup-save",function(){
      var b=picks();if(!b.city||!b.insBy||!b.jumin){say("lg-setup-msg","三个问题都要选（不知道住民税怎么交时选“不知道”）");return}
      if(P.ledgerOn&&b.city===P.city&&b.insBy===P.insBy&&b.jumin===P.jumin){say("lg-setup-msg","三个回答都没有改。"+((P.ledgerHist||[]).length?"要改以前某一次变化的日期，请用下面的“以前的变化”。":""));return}
      if(changed().length){b.ledgerFrom=picked("lg-why")==="all"?"all":$("lg-from").value;if(!b.ledgerFrom){say("lg-setup-msg","请选从哪天起变的");$("lg-from").focus();return}}
      patchP(b,"lg-setup-msg",function(){EDIT=false;WANT="";draw();toast("已保存，按你的回答列出了每一期");var h=$("lg-h");if(h)h.focus()});
    }));
    if(EDIT)row.appendChild(btn("取消","ghost","lg-setup-cancel",function(){EDIT=false;WANT="";draw();focusOn("lg-setup-edit")}));
    c.appendChild(row);
    var m=el("p","lead");m.id="lg-setup-msg";m.setAttribute("role","status");c.appendChild(m);
    if(EDIT&&(P.ledgerHist||[]).length)c.appendChild(histList());
    box.appendChild(c);show();
  }
  // 以前的变化：一条一条列出来，可以改日期或去掉
  var HNAME={insBy:"年金和医保",city:"住在哪个市",jumin:"住民税",age:"是不是20至59岁"};
  function hval(k,v){if(k==="age")return v?"是":"不是";var r={insBy:INS,city:CITIES,jumin:JUMIN}[k].filter(function(x){return x[0]===v})[0];return r?r[1].replace(/（.*|：.*/,""):"没说过"}
  function histList(){
    var d=el("div");d.id="lg-hist";d.appendChild(el("h4",null,"以前的变化"));var ul=el("ul","rem");
    P.ledgerHist.forEach(function(h){
      var li=el("li"),key=h.k+"/"+h.to,t=HNAME[h.k]+"："+ymdText(h.to)+"以前是“"+hval(h.k,h.v)+"”";li.appendChild(el("div",null,t));
      var f=el("form","q lg-form");f.setAttribute("data-nosubmit","");f.addEventListener("submit",function(e){e.preventDefault()});f.hidden=true;
      var di=dateIn("lg-h-"+h.k+"-"+h.to,"改成从哪天起变的",h.to,tomorrow());f.appendChild(di);
      var r2=el("div","row");r2.appendChild(btn("保存日期","act","lg-hsave-"+key,function(){var v=di.querySelector("input").value;if(!v)return;patchP({ledgerFix:{k:h.k,to:h.to,date:v}},"lg-setup-msg",function(){toast("已改好日期");focusOn("lg-setup-save")})}));f.appendChild(r2);
      var r=el("div","row mt0");
      r.appendChild(btn("改日期","ghost","lg-hedit-"+key,function(){f.hidden=!f.hidden;if(!f.hidden)di.querySelector("input").focus()}));
      r.appendChild(btn("去掉这次变化","ghost","lg-hdel-"+key,function(){if(!confirm("去掉以后，"+ymdText(h.to)+"以前的期也按后来的回答算。确定吗？"))return;patchP({ledgerFix:{k:h.k,to:h.to,date:null}},"lg-setup-msg",function(){toast("已去掉");focusOn("lg-setup-save")})}));
      li.appendChild(r);li.appendChild(f);ul.appendChild(li)});
    d.appendChild(ul);return d;
  }
  /* ---------- 一期 ---------- */
  function slotLine(s){
    var li=el("li"),d=el("div","lg-slot"),key=s.kind+"/"+s.period;li.setAttribute("data-slot",key);
    var st=STATUS[s.status]||["",""],title=el("b",null,s.label+"　"+s.periodText);d.appendChild(title);
    d.appendChild(el("span","tag"+(st[1]?" "+st[1]:""),s.inferred?"按你的设置视为公司代扣":st[0]));
    if(s.backfill)d.appendChild(el("span","tag","补记"));
    if(s.dueText)d.appendChild(el("small",null,s.dueText));
    if(s.status==="paid")d.appendChild(el("small",null,(s.paidOn?"缴纳日："+ymdText(s.paidOn):"补记：")+(s.onTime==="yes"?"（在期限当天或之前）":s.onTime==="late"?"（过了期限）":"（按期与否不确定）")+(s.method?"　方式："+(METHOD.filter(function(x){return x[0]===s.method})[0]||["",s.method])[1]:"")+(s.receipt?"　收据："+s.receipt:"")));
    if(s.inferred)d.appendChild(el("small",null,s.inferNote||""));
    if(s.coveredBy)d.appendChild(el("small",null,"按你记的“"+s.coveredBy.replace(/^FY(\d{4})$/,"$1年度（全年）")+"”算"));
    li.appendChild(d);
    var acts=el("div","row mt0");
    var self=s.via!=="company"||s.recorded&&s.status!=="company";
    if(s.status!=="paid"&&s.status!=="company"&&s.status!=="exempt"&&s.status!=="none"&&self){
      acts.appendChild(btn("我交了","act","lg-paid-"+key,function(){OPEN=key+"/paid";draw();var i=$("lg-f-date");if(i)i.focus()}));
      // 以前没记的期已经有统一的日期：只留“我交了”，免除和不用交的用“补记以前的”
      if(s.status!=="unrecorded"||!s.due)acts.appendChild(btn(s.dueSrc==="user"?"改缴款单上的期限":s.due?"缴款单上的日期不同":"填写缴款单上的期限","ghost","lg-due-"+key,function(){OPEN=key+"/due";draw();var i=$("lg-f-due");if(i)i.focus()}));
      if(s.status!=="unrecorded")acts.appendChild(btn("这一期不用交","ghost","lg-skip-"+key,function(){OPEN=key+"/skip";draw();var i=$("lg-f-skip");if(i)i.focus()}));
    }else if(s.status==="paid")acts.appendChild(btn("改","ghost","lg-edit-"+key,function(){OPEN=key+"/paid";draw();var i=$("lg-f-date");if(i)i.focus()}));
    // 标了“不用交”的：恢复成要交的，以前填的期限、方式、收据还在；什么都没填过的直接去掉这条记录
    if(s.status==="none"||s.status==="exempt"){if(s.recorded)acts.appendChild(btn("恢复成要交的","ghost","lg-undo-"+key,function(){
      if(s.dueSrc==="user"||s.method||s.receipt){put(s.kind,s.period,{via:"self"},"lg-msg").catch(function(){});return}
      H.api("DELETE","/users/"+H.uid()+"/ledger/"+s.kind+"/"+encodeURIComponent(s.period)).then(function(){toast("已恢复");return reload()}).then(function(){after(s.kind)}).catch(function(e){toast(H.why(e))})}))}
    else if(s.recorded)acts.appendChild(btn("删除这一期的记录","ghost","lg-del-"+key,function(){
      H.api("DELETE","/users/"+H.uid()+"/ledger/"+s.kind+"/"+encodeURIComponent(s.period)).then(function(){toast("已删除这一期的记录");return reload()}).then(function(){focusOn("lg-paid-"+key)||after(s.kind)}).catch(function(e){toast(H.why(e))})}));
    if(acts.childNodes.length)li.appendChild(acts);
    if(OPEN===key+"/paid")li.appendChild(paidForm(s));
    if(OPEN===key+"/due")li.appendChild(dueForm(s));
    if(OPEN===key+"/skip")li.appendChild(skipForm(s));
    return li;
  }
  function paidForm(s){
    var f=el("form","q lg-form");f.setAttribute("data-nosubmit","");f.addEventListener("submit",function(e){e.preventDefault()});
    f.appendChild(dateIn("lg-f-date","缴纳日",s.paidOn||today(),today()));
    f.appendChild(sel("lg-f-method","怎么交的",METHOD,s.method||""));
    var due0=s.dueSrc==="user"?s.due:"";f.appendChild(dateIn("lg-f-pdue","缴款单上写的期限（和统一的日期不同时填，可以空着）",due0));
    var l=el("label",null,"收据放在哪里（例：蓝色文件夹）");l.htmlFor="lg-f-receipt";var i=el("input");i.type="text";i.id="lg-f-receipt";i.maxLength=60;i.value=s.receipt||"";i.setAttribute("aria-describedby","lg-f-hint");l.appendChild(i);f.appendChild(l);
    var hint=el("small",null,"不要写账号、卡号等号码，也不能上传照片。");hint.id="lg-f-hint";f.appendChild(hint);
    var row=el("div","row");
    row.appendChild(btn("保存","act","lg-f-save",function(){
      var b={via:"self",paidOn:$("lg-f-date").value};if(!b.paidOn){say("lg-f-msg","请选缴纳日");return}
      if($("lg-f-method").value)b.method=$("lg-f-method").value;if(i.value.trim())b.receipt=i.value.trim();
      var d1=$("lg-f-pdue").value;if(d1!==due0)b.due=d1||null;
      put(s.kind,s.period,b,"lg-f-msg").catch(function(){});
    }));
    row.appendChild(btn("取消","ghost","lg-f-cancel",function(){shut(s,s.status==="paid"?"edit":"paid")}));f.appendChild(row);
    var m=el("p","lead");m.id="lg-f-msg";m.setAttribute("role","status");f.appendChild(m);
    return f;
  }
  // 不用交的一期：免除、猶予已经获批，或没有这一期的缴款单。记下以后不再提醒，点“恢复成要交的”就回来
  function skipForm(s){
    var f=el("form","q lg-form");f.setAttribute("data-nosubmit","");f.addEventListener("submit",function(e){e.preventDefault()});
    f.appendChild(sel("lg-f-skip","为什么不用交",[["none","没有这一期的缴款单，或本来就不用我交"],["exempt","免除或缓缴（猶予）已经获批"]],"none"));
    f.appendChild(el("small",null,"不确定要不要交的，请先问区役所或年金事务所。记下以后这一期不再提醒，点“恢复成要交的”就回到原来的样子。"));
    var row=el("div","row");
    row.appendChild(btn("保存","act","lg-f-skip-save",function(){put(s.kind,s.period,{via:$("lg-f-skip").value},"lg-f-msg").catch(function(){})}));
    row.appendChild(btn("取消","ghost","lg-f-cancel",function(){shut(s,"skip")}));f.appendChild(row);
    var m=el("p","lead");m.id="lg-f-msg";m.setAttribute("role","status");f.appendChild(m);
    return f;
  }
  function dueForm(s){
    var f=el("form","q lg-form");f.setAttribute("data-nosubmit","");f.addEventListener("submit",function(e){e.preventDefault()});
    f.appendChild(dateIn("lg-f-due","缴款单上写的期限（纳期限）",s.dueSrc==="user"?s.due:""));
    var row=el("div","row");
    row.appendChild(btn("保存","act","lg-f-due-save",function(){var d=$("lg-f-due").value;if(!d){say("lg-f-msg","请选缴款单上的期限");return}
      var b={via:"self",due:d};if(s.method)b.method=s.method;if(s.receipt)b.receipt=s.receipt;put(s.kind,s.period,b,"lg-f-msg").catch(function(){})}));
    row.appendChild(btn("取消","ghost","lg-f-cancel",function(){shut(s,"due")}));f.appendChild(row);
    var m=el("p","lead");m.id="lg-f-msg";m.setAttribute("role","status");f.appendChild(m);
    return f;
  }
  /* ---------- 添加一期（照缴款单填） ---------- */
  function years(){var y=+today().slice(0,4),o=[];for(var i=y+1;i>=y-5;i--)o.push([String(i),i+"年"]);return o}
  function months(){var o=[];for(var i=1;i<=12;i++)o.push([(i<10?"0":"")+i,i+"月"]);return o}
  function addCard(box){
    var d=el("details","lg-more");d.id="lg-add";if(OPEN==="add")d.open=true;d.addEventListener("toggle",function(){if(d.open)OPEN="add";else if(OPEN==="add")OPEN=null});
    d.appendChild(el("summary",null,"添加一期（照缴款单填）"));
    d.appendChild(el("p","lead","上面没有列出的期（例如大阪市以外的国保、住民税）：照缴款单上的那一期添加，期限也照缴款单填。"));
    var f=el("form","q");f.setAttribute("data-nosubmit","");f.addEventListener("submit",function(e){e.preventDefault()});
    f.appendChild(sel("lg-a-kind","种类",KIND,"health"));
    f.appendChild(sel("lg-a-year","年份（住民税写年度：6月到翌年5月算一个年度）",years(),today().slice(0,4)));
    f.appendChild(sel("lg-a-month","月份（年金写哪个月份的保险料；国保写这一期的期限在几月）",months(),today().slice(5,7)));
    f.appendChild(sel("lg-a-n","住民税的第几期",[["1","第1期"],["2","第2期"],["3","第3期"],["4","第4期"]],"1"));
    f.appendChild(dateIn("lg-a-due","缴款单上写的期限",""));
    d.appendChild(f);
    var row=el("div","row");row.appendChild(btn("添加","act","lg-a-save",function(){
      var k=$("lg-a-kind").value,p=k==="jumin"?"FY"+$("lg-a-year").value+"-"+$("lg-a-n").value:$("lg-a-year").value+"-"+$("lg-a-month").value,b={via:"self",fresh:true};
      if($("lg-a-due").value)b.due=$("lg-a-due").value;
      JUST=k+"/"+p;put(k,p,b,"lg-a-msg").then(function(){focusOn("lg-paid-"+k+"/"+p)}).catch(function(){}).then(function(){JUST=null});
    }));d.appendChild(row);
    var m=el("p","lead");m.id="lg-a-msg";m.setAttribute("role","status");d.appendChild(m);
    box.appendChild(d);
  }
  /* ---------- 补记以前的：先预览，再勾“是我自己的记录”，才补记 ---------- */
  function backfillCard(box){
    var d=el("details","lg-more");d.id="lg-bf";if(OPEN==="bf")d.open=true;d.addEventListener("toggle",function(){if(d.open)OPEN="bf";else if(OPEN==="bf")OPEN=null});
    d.appendChild(el("summary",null,"补记以前的"));
    d.appendChild(el("p","lead","以前交过的很多期可以一次补记。只记你自己的记录（看存折、收据或年金记录），不要照网上查到的写。"));
    var f=el("form","q");f.setAttribute("data-nosubmit","");f.addEventListener("submit",function(e){e.preventDefault()});
    var b0=BF||{};
    f.appendChild(sel("lg-b-kind","种类",KIND,b0.kind||"pension"));
    f.appendChild(sel("lg-b-fy","从哪年",years(),(b0.from||"").slice(0,4)||String(+today().slice(0,4)-1)));
    f.appendChild(sel("lg-b-fm","从几月",months(),(b0.from||"").slice(5,7)||"01"));
    f.appendChild(sel("lg-b-ty","到哪年",years(),(b0.to||"").slice(0,4)||String(+today().slice(0,4)-1)));
    f.appendChild(sel("lg-b-tm","到几月",months(),(b0.to||"").slice(5,7)||"12"));
    d.appendChild(f);
    var v=group("这些月是");radios(v,"lg-b-via",[["self","自己交的"],["company","公司从工资扣的"],["exempt","免除或缓缴（猶予）"],["none","不用我交（例如不在日本，或由家人扶养）"]],b0.via||"self");d.appendChild(v);
    var t=group("自己交的那些，是否都按期交了");t.id="lg-b-ontime";radios(t,"lg-b-on",[["yes","是"],["unknown","不记得"]],b0.onTime||"");d.appendChild(t);
    var row=el("div","row");row.appendChild(btn("预览","ghost","lg-b-preview",function(){preview()}));d.appendChild(row);
    var out=el("div");out.id="lg-b-out";d.appendChild(out);
    if(b0.preview)previewBox(out,b0);
    var m=el("p","lead");m.id="lg-b-msg";m.setAttribute("role","status");d.appendChild(m);
    box.appendChild(d);
  }
  function bfBody(){return {kind:$("lg-b-kind").value,from:$("lg-b-fy").value+"-"+$("lg-b-fm").value,to:$("lg-b-ty").value+"-"+$("lg-b-tm").value,via:picked("lg-b-via")||"self",onTime:picked("lg-b-on")}}
  function preview(){
    var b=bfBody();if(b.via!=="self")delete b.onTime;else if(!b.onTime){say("lg-b-msg","请选是否都按期交了（不记得也可以）");return}
    b.preview=true;say("lg-b-msg","");
    H.api("POST","/users/"+H.uid()+"/ledger/backfill",b).then(function(r){BF=Object.assign({},b,{preview:r});OPEN="bf";draw();var c=$("lg-b-ok");if(c)c.focus()}).catch(function(e){say("lg-b-msg",H.why(e))});
  }
  function previewBox(out,b){
    var r=b.preview;out.appendChild(el("p","lead","会补记 "+r.n+" 期："+(r.periods.length?r.periods.join("、"):"（没有）")+(r.skipped.length?"。已经记过、会跳过的："+r.skipped.join("、"):"")));
    if(!r.n)return;
    var l=el("label","check"),c=el("input");c.type="checkbox";c.id="lg-b-ok";l.htmlFor="lg-b-ok";l.appendChild(c);l.appendChild(document.createTextNode("我确认这些是我自己的记录（不是网上查到的）"));out.appendChild(l);
    var go=btn("补记 "+r.n+" 期","act","lg-b-go",function(){
      if(!c.checked)return;var body=Object.assign({},b);delete body.preview;body.confirm=true;go.disabled=true;
      H.api("POST","/users/"+H.uid()+"/ledger/backfill",body).then(function(x){BF=null;OPEN=null;toast("已补记 "+x.n+" 期");return reload()}).catch(function(e){go.disabled=false;say("lg-b-msg",H.why(e))});
    });go.id="lg-b-go";go.disabled=true;c.onchange=function(){go.disabled=!c.checked};out.appendChild(go);
  }
  /* ---------- 整页 ---------- */
  function draw(){
    var box=$("lg-body");if(!box)return;keepFocus(function(){
    box.textContent="";var bn=$("lg-banner");bn.hidden=true;bn.textContent="";
    if(!V){box.appendChild(el("p","lead","正在读取…"));return}
    if(!V.applicable){box.appendChild(el("p","lead",V.why));return}
    if(V.setupNeeded.length||EDIT)setupCard(box);
    else{var er=el("div","row");er.appendChild(btn("改这三个回答（住在哪个市、怎么交）","ghost","lg-setup-edit",function(){EDIT=true;draw();var h=document.querySelector("#lg-setup-card h3");if(h){h.tabIndex=-1;h.focus()}}));box.appendChild(er)}
    // 过了期限没记录的（设置缴费记录之后才过期的，或你自己填的期限）：页面顶上提示，带资料里的补救说明；更早的只说“还没记录”，不吓人
    if(V.overdue.length){bn.hidden=false;bn.appendChild(el("b",null,"有 "+V.overdue.length+" 期过了期限还没记录缴纳。"));
      var seen={};V.overdue.forEach(function(s){var r=s.remedy;if(seen[r.text])return;seen[r.text]=1;var p=el("p",null,"资料写的："+r.text);
        if(r.node){var a=el("a","gl-node","看 "+r.node);a.href="#route";a.onclick=function(){if(H.openNode)H.openNode(r.node)};p.appendChild(a)}bn.appendChild(p)});
      bn.appendChild(el("p",null,"已经交了的，点那一期的“我交了”记下日期；不用你交的，点“这一期不用交”。"))}
    else if(V.unrecorded){bn.hidden=false;bn.textContent="有 "+V.unrecorded+" 期还没记录。交过的可以用下面的“补记以前的”一次记下。"}
    V.kinds.forEach(function(k){
      var sec=el("section","lg-kind");sec.setAttribute("data-kind",k.kind);
      sec.appendChild(el("h3",null,k.label+"："+k.viaLabel));if(k.hint)sec.appendChild(el("p","lead",k.hint));
      var ss=V.slots.filter(function(s){return s.kind===k.kind});
      var due=ss.filter(function(s){return s.status==="due"}),next=due.slice(0,2),later=due.slice(2).filter(function(s){return s.recorded}),od=ss.filter(function(s){return s.status==="overdue"}),past=ss.filter(function(s){return s.status!=="due"&&s.status!=="overdue"}).reverse();
      var ul=el("ul","rem");next.concat(od).forEach(function(s){ul.appendChild(slotLine(s))});if(ul.childNodes.length)sec.appendChild(ul);
      // 自己添加过、还没到的（例如住民税的后几期）：收在一起，不能让人以为没存上
      if(later.length){var dl=el("details","lg-later");dl.open=later.some(function(s){return OPEN&&OPEN.indexOf(s.kind+"/"+s.period+"/")===0||s.kind+"/"+s.period===JUST});dl.appendChild(el("summary",null,"以后的、你填过的 "+later.length+" 期"));var ll=el("ul","rem");later.forEach(function(s){ll.appendChild(slotLine(s))});dl.appendChild(ll);sec.appendChild(dl)}
      if(past.length){var dt=el("details","lg-past");dt.open=past.some(function(s){return OPEN&&OPEN.indexOf(s.kind+"/"+s.period+"/")===0});dt.appendChild(el("summary",null,"以前的和已经处理的 "+past.length+" 期"));var pl=el("ul","rem");past.forEach(function(s){pl.appendChild(slotLine(s))});dt.appendChild(pl);sec.appendChild(dt)}
      if(!ss.length)sec.appendChild(el("p","lead","还没有要列的期。"));
      box.appendChild(sec);
    });
    addCard(box);backfillCard(box);
    var cv=$("lg-cov");if(cv)cv.textContent=V.coverage?V.coverage.text:"";
    });
  }
  /* ---------- 永驻体检里的时间线（GET /pr-timeline） ---------- */
  function drawTimeline(T){
    var ol=$("tl-list"),ul=$("tl-breaks");if(!ol||!ul)return;ol.textContent="";ul.textContent="";
    if(!T)return;
    if(!T.earliest)ol.appendChild(el("li",null,T.why||"算不出最早时点。"));
    T.milestones.forEach(function(m){var li=el("li"),sp=el("span",null,m.text);if(m.node)sp.appendChild(el("span","tag info",m.node));li.appendChild(sp);li.appendChild(el("time",null,m.dateText));ol.appendChild(li)});
    T.breaks.forEach(function(b){var li=el("li"),sp=el("span",null,b.text.replace(/^【待核实】/,""));sp.appendChild(el("span","tag info",b.node));if(!b.verified)sp.appendChild(el("span","tag","待核实"));li.appendChild(sp);ul.appendChild(li)});
    $("tl-note").textContent=T.note||"";
  }
  window.ZLedger={init:function(h){H=h},load:load,draw:draw,drawTimeline:drawTimeline,edit:function(w){EDIT=true;WANT=w||"";if(V)draw()},reset:function(){V=null;OPEN=null;BF=null;EDIT=false;WANT=""}};
})();
