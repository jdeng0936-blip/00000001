/* 在留导航 网页端：日语考试（#exams）。打开这一页时才加载（首页的大小有预算）。
   资料、日期、结果的影响都由服务器算（GET /api/exams、/users/:id/exams、/exams/effects，见 src/exams.js、src/engine.js），这里只显示和收集用户自己的记录：
   - 资料里的日期标“待核实，请以官网为准”，只在这一页显示；你填的日期、你核对官网后记下的日期才进“提醒”和提醒邮件；
   - 考试结果不记受验番号（服务器拒绝号码，页面把服务器的说明原样显示，输入保留）；
   - 结果的影响是自测，不是能否获批的判断；不保证考试结果；“日语学习”类服务商含推广，链接放在免费资源下面。
   用到 index.js 里的全局函数（el、$、toast、announce、openDrawer、openCompare、LGH）；文字一律 textContent。
   用语：不写排名、推荐、通过率一类的话（test/web-pages.test.js 查这个文件）。 */
(function(){
  var D=null,U=null,EDIT=null,FX=null; // D：考试资料；U：我的计划和成绩；EDIT：正在改的成绩；FX：上面“会改变什么”自测的结果
  function H(){return window.LGH}
  function say(id,t){var m=$(id);if(m)m.textContent=t||""}
  function btn(t,cls,k,fn){var b=el("button",cls||"ghost",t);b.type="button";if(k)b.setAttribute("data-k",k);b.onclick=fn;return b}
  function field(id,label,inp){var l=el("label",null,label);l.htmlFor=id;inp.id=id;l.appendChild(inp);return l}
  function sel(list,cur){var s=el("select");list.forEach(function(o){var e=el("option",null,o[1]);e.value=o[0];s.appendChild(e)});if(cur!=null)s.value=cur;return s}
  function inp(type,v){var i=el("input");i.type=type;i.value=v==null?"":String(v);return i}
  function today(){return (window.VIEW&&VIEW.today)||new Date(Date.now()+324e5).toISOString().slice(0,10)}
  function src(box,x){if(!x||!/^https:\/\//.test(x[1]))return;var a=el("a","rem-src","官方页面："+x[0]);a.href=x[1];a.target="_blank";a.rel="noopener";box.appendChild(a)}
  function exam(id){return D?D.exams.filter(function(e){return e.id===id})[0]:null}
  function row(e,key){var r=e&&e.rows.filter(function(x){return x[0]===key})[0];return r?(r[2]?"":"【待核实】")+r[1]:""}
  // 标题 tabIndex=-1：保存、删除之后 after() 把焦点放回这里（点过的按钮已经随重画没了，不然焦点掉到页面开头）
  function sec(id,title){var s=el("section","panel"),h=el("h2",null,title);h.id=id;h.tabIndex=-1;s.setAttribute("aria-labelledby",id);s.appendChild(h);return s}
  // 级别或分数：有级别的考试给下拉框，有分数的给数字框（JLPT 两样都有）
  function scaleIns(e,pre,cur){
    var sc=(e&&e.scale)||{},out=el("div","row"),lv=null,scr=null,range=sc.kind==="score"?sc:sc.score;
    if(sc.kind==="level"){lv=sel([["","不填"]].concat(sc.levels.map(function(x){return [x,x]})),cur&&cur.level||"");out.appendChild(field(pre+"-lv","级别",lv))}
    if(range){scr=inp("text",cur&&cur.score!=null?cur.score:"");scr.inputMode="numeric";out.appendChild(field(pre+"-sc","分数（"+range.min+"至"+range.max+"，可不填）",scr))}
    if(!lv&&!scr)out.appendChild(el("small",null,"这个考试的级别和分数资料里没有，不用填。"));
    return {box:out,level:function(){return lv?lv.value:""},score:function(){return scr?scr.value.trim():""}};
  }
  // 正在读的时候再叫一次，用同一次的结果（index.js 重读路线时也会叫，免得画两遍、焦点丢掉）
  // 重读出来的和画着的一样就不重画：不然正在选、正在填的内容和自测的结果都没了（刚打开应用时会多读一次）。force：保存、删除之后一定重画
  var ING=null,DRAWN="",FORCE=false;
  function load(force){
    if(force===true)FORCE=true; // 正好有一次在读：由那一次读完时重画
    var h=H();if(!h||!h.uid()){say("ex-msg","连上服务器后才能看日语考试");return Promise.resolve()}
    if(ING)return ING;
    var id=h.uid();say("ex-msg","正在读取…");
    ING=Promise.all([D?D:h.api("GET","/exams"),h.api("GET","/users/"+id+"/exams")]).then(function(r){if(h.uid()!==id)return;D=r[0];U=r[1];say("ex-msg","");var k=JSON.stringify([id,today(),U]);if(FORCE||k!==DRAWN||!$("ex-body").firstChild)draw();DRAWN=k;FORCE=false}).catch(function(e){say("ex-msg","没有读出来："+h.why(e))}).then(function(){ING=null});
    return ING;
  }
  // 写了之后：服务器的“我的情况”可能变了（用成绩更新日语水平），路线、提醒、目标也要重读；这一页由 index.js 在重读时一起重画
  function after(t,focus){toast(t);announce(t);var h=H();return Promise.resolve(h.pull?h.pull():h.refresh()).then(function(){return load(true)}).then(function(){var f=focus&&$(focus);if(f)f.focus()})}
  function draw(){
    var box=$("ex-body");if(!box)return;box.textContent="";
    var j=exam("jlpt");
    // 第一次考日语？先看这三点（只用资料里的行）
    var s0=sec("ex-first-h","第一次考日语？先看这三点"),ul=el("ul","rem");
    [["级别","级别"],["一年几次","考试时间"],["在哪里报名","报名方法"]].forEach(function(x){var t=row(j,x[1]);if(t){var li=el("li"),d=el("div");d.appendChild(el("b",null,x[0]+"　"));d.appendChild(document.createTextNode(t));li.appendChild(d);ul.appendChild(li)}});
    s0.appendChild(ul);(j&&j.src||[]).forEach(function(x){src(s0,x)});
    s0.appendChild(el("p","lead","待核实＝我们还没对照官网核对，请以官网为准。本应用不代报名，也不保证考试结果。"));
    // 例句只放在输入框的提示文字里（不填进去）：点一下就发出去的话，等于替用户说了一句没发生的“合格了”
    s0.appendChild(btn("用一句话告诉助手你的考试结果","ghost","ex-ai",function(){if(window.askExample)askExample("我X年X月考了JLPT N2，结果是合格（或不合格），帮我记一下")}));
    box.appendChild(s0);
    box.appendChild(effects());
    var s2=sec("ex-cmp-h","比较几种考试和学法");
    s2.appendChild(el("p","lead","按同样的几个方面并排列出（考试费、多久出成绩、一年几次、资料可靠程度）；按你在“我的情况”里选的重点排列，不是推荐。"));
    var c1=el("div"),c2=el("div"),r2=el("div","row");
    r2.appendChild(btn("并排比较几种考试","ghost","ex-cmp-exams",function(){openCompare(c1,"exams")}));
    r2.appendChild(btn("并排比较几种学法","ghost","ex-cmp-study",function(){openCompare(c2,"study")}));
    s2.appendChild(r2);s2.appendChild(c1);s2.appendChild(c2);box.appendChild(s2);
    box.appendChild(plans());
    box.appendChild(results());
    box.appendChild(resources());
  }
  /* ---------- 考试结果会改变什么（自测） ---------- */
  function effList(list){var ul=el("ul","rem");list.forEach(function(x){var li=el("li"),d=el("div");d.appendChild(el("b",null,x.label+"　"));d.appendChild(document.createTextNode(x.text));d.appendChild(el("span","tag",x.basis==="none"?"无资料":x.basis==="verified"?"资料（已核实）":x.basis==="user"?"按你填的":"资料（待核实）"));li.appendChild(d);ul.appendChild(li)});return ul}
  function effects(){
    var s=sec("ex-eff-h","考试结果会改变什么（自测）");
    s.appendChild(el("p","lead","按资料和你填的条件自测，不是能否获批的判断；什么都不保存。"));
    if(U.latestPassed&&U.effects&&U.effects.length){s.appendChild(el("h3",null,"按你记录的："+U.latestPassed.text));s.appendChild(effList(U.effects))}
    var f=el("form","q");f.setAttribute("data-nosubmit","");
    var es=sel(D.exams.filter(function(e){return e.scale&&e.scale.kind!=="none"}).map(function(e){return [e.id,e.name]}),FX?FX.exam:"jlpt"),hold=el("div"),sc=null;
    function redraw(){hold.textContent="";sc=scaleIns(exam(es.value),"ex-ef",FX&&FX.exam===es.value?FX:null);hold.appendChild(sc.box)}
    es.onchange=function(){FX=null;redraw()};f.appendChild(field("ex-ef-exam","考试",es));f.appendChild(hold);redraw();
    var out=el("div");out.setAttribute("aria-live","polite");
    f.appendChild(btn("看看会改变什么","act","ex-ef-go",function(){
      var q="?exam="+encodeURIComponent(es.value)+(sc.level()?"&level="+encodeURIComponent(sc.level()):"")+(sc.score()?"&score="+encodeURIComponent(sc.score()):"");
      H().api("GET","/users/"+H().uid()+"/exams/effects"+q).then(function(r){FX=r;out.textContent="";out.appendChild(el("p","lead",r.note));out.appendChild(effList(r.effects))}).catch(function(e){out.textContent="";out.appendChild(el("p","lead",H().why(e)))});
    }));
    s.appendChild(f);s.appendChild(out);return s;
  }
  /* ---------- 我的考试计划 ---------- */
  function plans(){
    var s=sec("ex-plan-h","我的考试计划");
    s.appendChild(el("p","lead",U.note));
    var ul=el("ul","rem");ul.id="ex-plans";
    U.plans.forEach(function(p){
      var li=el("li"),d=el("div");li.setAttribute("data-plan",p.id);
      d.appendChild(el("b",null,p.examName+"　"+(p.session||"自己填的日期")+(p.target?"　目标："+p.target:"")));
      var ol=el("ol","rem");
      p.timeline.forEach(function(x){var t=el("li"),sp=el("span",null,x.label+"："+x.dateText+x.note+(x.past?"（已过）":""));t.appendChild(sp);
        if(x.mailed)sp.appendChild(el("span","tag info","进提醒"));
        // 资料里还没核实的日期：用户自己打开官网核对一致后，记为“你核对官网后记下的”
        if(x.src==="data"&&!x.verified&&!x.past)t.appendChild(btn("我核对过官网，记为我填的","ghost","ex-adopt-"+p.id+"-"+x.key,function(){
          if(!window.confirm("请先打开官网，确认“"+x.label+"”是"+x.dateText+"。一致的话记为你核对官网后记下的日期，会出现在提醒里。"))return;
          H().api("PUT","/users/"+H().uid()+"/exam-plans/"+p.id,{adopt:[x.key]}).then(function(){return after("已记为你核对官网后记下的日期","ex-plan-h")}).catch(function(e){toast(H().why(e))})}));
        ol.appendChild(t)});
      d.appendChild(ol);
      // 一个进提醒的日期都没有（还没公布、只有资料里待核实的、或都过了）：说清楚提醒里不会出现，并把“自己填或改日期”打开
      var live=p.timeline.filter(function(x){return !x.past}),none=!live.some(function(x){return x.mailed});
      if(none)d.appendChild(el("p","lead",!p.timeline.length?"这份计划还没有日期，提醒里不会出现。考试日期公布后，在下面“自己填或改日期”里按官网填上。":!live.length?"这份计划的日期都过了，提醒里不会出现。":"资料里的日期还没核实，提醒里不会出现。核对官网后点“我核对过官网”，或在下面“自己填或改日期”里填上。"));
      (p.src||[]).slice(0,1).forEach(function(x){src(d,x)});
      // 自己填或改日期（资料里没有的日期，例如明年的考试日，按官网自己填）
      var dt=el("details"),sm=el("summary",null,"自己填或改日期");dt.appendChild(sm);if(!p.timeline.length)dt.open=true;var ff=el("div","row"),ins={};
      ["applyOpen","applyClose","exam","result","cert"].forEach(function(k){var cur=p.timeline.filter(function(x){return x.key===k&&x.src==="user"})[0];ins[k]=inp("date",cur?cur.date:"");ff.appendChild(field("ex-pd-"+p.id+"-"+k,LABEL[k],ins[k]))});
      dt.appendChild(ff);
      dt.appendChild(btn("保存日期","act","ex-pd-save-"+p.id,function(){var b={};Object.keys(ins).forEach(function(k){var had=p.timeline.some(function(x){return x.key===k&&x.src==="user"});if(ins[k].value||had)b[k]=ins[k].value});
        H().api("PUT","/users/"+H().uid()+"/exam-plans/"+p.id,{dates:b}).then(function(){return after("已保存日期","ex-plan-h")}).catch(function(e){say("ex-pd-msg-"+p.id,H().why(e))})}));
      var pm=el("p","lead");pm.id="ex-pd-msg-"+p.id;pm.setAttribute("role","status");dt.appendChild(pm);d.appendChild(dt);
      li.appendChild(d);
      li.appendChild(btn("删除","ghost","ex-plan-del-"+p.id,function(){if(!window.confirm("删除这份考试计划？提醒里的日期也一起去掉。"))return;
        H().api("DELETE","/users/"+H().uid()+"/exam-plans/"+p.id).then(function(){return after("已删除考试计划","ex-plan-h")}).catch(function(e){toast(H().why(e))})}));
      ul.appendChild(li)});
    if(!U.plans.length)ul.appendChild(el("li",null,"还没有考试计划。"));
    s.appendChild(ul);
    // 新建：先选考试和场次（资料里的日期标待核实），资料里没有的日期自己填
    var dt=el("details");dt.id="ex-new";dt.appendChild(el("summary",null,"新建考试计划"));
    dt.appendChild(el("p","lead","可以先在上面并排比较几种考试再选。资料里的日期标“待核实”，只在这一页显示；你自己填的日期会进提醒。"));
    var f=el("div","q"),es=sel(D.exams.map(function(e){return [e.id,e.name]}),"jlpt"),ss=el("select"),tg=el("select"),u1=inp("date",""),u2=inp("date","");
    // 场次：考试日已过的标“（已过）”；默认选下一个还没考的（考试日没公布的也算），不是最后一个
    function past(x){var d=x.dates&&x.dates.exam;return !!(d&&d.date&&d.date<today())}
    function fill(){var e=exam(es.value);ss.textContent="";[["","没有场次，我自己填日期"]].concat(e.sessions.map(function(x){return [x.id,x.label+(past(x)?"（已过）":"（资料，待核实）")]})).forEach(function(o){var op=el("option",null,o[1]);op.value=o[0];ss.appendChild(op)});
      var nx=e.sessions.filter(function(x){return !past(x)})[0];ss.value=nx?nx.id:"";
      tg.textContent="";[["","不填"]].concat(e.scale&&e.scale.kind==="level"?e.scale.levels.map(function(x){return [x,x]}):[]).forEach(function(o){var op=el("option",null,o[1]);op.value=o[0];tg.appendChild(op)})}
    es.onchange=fill;fill();
    f.appendChild(field("ex-n-exam","考试",es));f.appendChild(field("ex-n-sess","场次",ss));f.appendChild(field("ex-n-target","目标级别",tg));
    f.appendChild(field("ex-n-close","报名截止（按官网自己填，可不填）",u1));f.appendChild(field("ex-n-day","考试日（按官网自己填，可不填）",u2));
    dt.appendChild(f);
    dt.appendChild(btn("保存考试计划","act","ex-n-save",function(){var b={examId:es.value},dd={};if(ss.value)b.sessionId=ss.value;if(tg.value)b.target=tg.value;if(u1.value)dd.applyClose=u1.value;if(u2.value)dd.exam=u2.value;if(Object.keys(dd).length)b.dates=dd;
      H().api("POST","/users/"+H().uid()+"/exam-plans",b).then(function(){return after(dd.applyClose||dd.exam?"已保存考试计划":"已保存考试计划。还没填日期，提醒里不会出现","ex-plan-h")}).catch(function(e){say("ex-n-msg",H().why(e))})}));
    var m=el("p","lead");m.id="ex-n-msg";m.setAttribute("role","status");dt.appendChild(m);
    s.appendChild(dt);return s;
  }
  var LABEL={applyOpen:"报名开始",applyClose:"报名截止",exam:"考试日",result:"发布成绩",cert:"收到证明书"};
  /* ---------- 记录考试结果 ---------- */
  function results(){
    var s=sec("ex-res-h","记录考试结果"),cur=EDIT;
    var ul=el("ul","rem");ul.id="ex-results";
    U.results.forEach(function(r){var li=el("li"),d=el("div");li.setAttribute("data-result",r.id);d.appendChild(el("b",null,r.text));
      if(r.applied)d.appendChild(el("span","tag ok","已更新日语水平"));if(r.certOn)d.appendChild(el("small",null,"收到证明书："+r.certOn));if(r.note)d.appendChild(el("small",null,"备注："+r.note));li.appendChild(d);
      li.appendChild(btn("修改","ghost","ex-res-edit-"+r.id,function(){EDIT=r;draw();var f=$("ex-r-exam");if(f)f.focus()}));
      li.appendChild(btn("删除","ghost","ex-res-del-"+r.id,function(){if(!window.confirm("删除这条考试记录？你记录的日语水平不会跟着改回去。需要的话，到“目标”页的永住体检里改“日语水平”，在“选方案”的高度人才积分规划里改“日语”。"))return;
        H().api("DELETE","/users/"+H().uid()+"/exam-results/"+r.id).then(function(){if(EDIT&&EDIT.id===r.id)EDIT=null;return after("已删除考试记录","ex-res-h")}).catch(function(e){toast(H().why(e))})}));
      ul.appendChild(li)});
    if(!U.results.length)ul.appendChild(el("li",null,"还没有考试记录。"));
    s.appendChild(ul);
    var f=el("div","q");f.appendChild(el("h3",null,cur?"改这条记录":"记一条新的"));
    var es=sel(D.exams.map(function(e){return [e.id,e.name]}),cur?cur.examId:"jlpt"),hold=el("div"),sc=null,dy=inp("date",cur&&cur.takenOn||""),ce=inp("date",cur&&cur.certOn||""),nt=inp("text",cur&&cur.note||"");
    dy.max=today();ce.max=today();nt.maxLength=60;
    function redraw(){hold.textContent="";sc=scaleIns(exam(es.value),"ex-r",cur&&cur.examId===es.value?cur:null);hold.appendChild(sc.box)}
    es.onchange=redraw;f.appendChild(field("ex-r-exam","考试",es));f.appendChild(field("ex-r-day","考试日期",dy));f.appendChild(hold);redraw();
    var fs=el("fieldset","st-sub");fs.appendChild(el("legend",null,"合格与否"));
    [["yes","合格"],["no","不合格"],["na","没有合格不合格（只有分数）"]].forEach(function(o){var l=el("label","check"),r=el("input");r.type="radio";r.name="ex-r-pass";r.value=o[0];r.id="ex-r-pass-"+o[0];r.checked=(cur?cur.passed:"yes")===o[0];l.htmlFor=r.id;l.appendChild(r);l.appendChild(document.createTextNode(o[1]));fs.appendChild(l)});
    f.appendChild(fs);f.appendChild(field("ex-r-cert","收到证明书的日期（可不填）",ce));f.appendChild(field("ex-r-note","备注（不要写受验番号、准考证号）",nt));
    var al=el("label","check"),ap=el("input");ap.type="checkbox";ap.id="ex-r-apply";ap.checked=true;al.htmlFor="ex-r-apply";al.appendChild(ap);al.appendChild(document.createTextNode("用这个结果更新我记录的日语水平（“目标”页永住体检的“日语水平”，填过积分条件的连“日语”一项；积分自测和路线图跟着变）"));f.appendChild(al);
    // 日语水平记在哪里、以后怎么改（“我的情况”那一栏里没有日语）
    var wh=el("p","lead");wh.appendChild(document.createTextNode("日语水平以后要改："));var a1=el("a",null,"“目标”页的永住体检");a1.href="#goal";wh.appendChild(a1);wh.appendChild(document.createTextNode("里的“日语水平”，"));
    var a2=el("a",null,"“选方案”的高度人才积分规划");a2.href="#plans";wh.appendChild(a2);wh.appendChild(document.createTextNode("里的“日语”。"));f.appendChild(wh);
    var row=el("div","row");
    row.appendChild(btn(cur?"保存修改":"记下考试结果","act","ex-r-save",function(){
      var p=document.querySelector('input[name="ex-r-pass"]:checked'),b={examId:es.value,passed:p?p.value:"",takenOn:dy.value,certOn:ce.value,note:nt.value.trim(),level:sc.level(),score:sc.score(),apply:ap.checked};
      if(!b.score)b.score=null;var path="/users/"+H().uid()+"/exam-results"+(cur?"/"+cur.id:"");
      H().api(cur?"PUT":"POST",path,b).then(function(r){
        if(r.needConfirm==="downgrade"&&window.confirm("这个结果比你记录的日语水平（“目标”页永住体检的“日语水平”）低。要改成这个结果吗？（不改也已经记下了这条成绩）"))
          return H().api("PUT","/users/"+H().uid()+"/exam-results/"+r.result.id,{apply:true,allowDowngrade:true}).then(function(){return "已记下，并更新了日语水平"});
        return r.applied?"已记下，并更新了日语水平":"已记下考试结果";
      }).then(function(t){EDIT=null;return after(t,"ex-res-h")}).catch(function(e){say("ex-r-msg",H().why(e))});
    }));
    if(cur)row.appendChild(btn("不改了","ghost","ex-r-cancel",function(){EDIT=null;draw();var h=$("ex-res-h");if(h)h.focus()}));
    f.appendChild(row);var m=el("p","lead");m.id="ex-r-msg";m.setAttribute("role","status");f.appendChild(m);
    s.appendChild(f);return s;
  }
  /* ---------- 免费的学习资源（服务商的链接放在下面，含推广） ---------- */
  function resources(){
    var s=sec("ex-res2-h","免费的学习资源"),ul=el("ul","rem");
    s.appendChild(el("p","lead","公共机构的日语教室和公开教材；学了不代表满足任何在留要件。不列民间学校的名字。"));
    D.resources.forEach(function(x){var li=el("li"),d=el("div");d.appendChild(el("b",null,x.title+"　"));d.appendChild(document.createTextNode(x.text));d.appendChild(el("span","tag"+(x.v?" ok":""),x.v?"已对照官方页面":"待核实"));src(d,x.src);li.appendChild(d);ul.appendChild(li)});
    s.appendChild(ul);
    var p=el("ul","rem"),li=el("li"),a=el("a",null,"找“日语学习”类服务商（含推广）");a.href="#providers?cat=jplang";li.appendChild(el("span",null,"日语课程和考试辅导不是士业；名单按入驻先后排，含推广。"));li.appendChild(a);p.appendChild(li);s.appendChild(p);
    return s;
  }
  window.ZExams={load:load};
})();
