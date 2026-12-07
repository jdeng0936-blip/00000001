// 文书准备（服务器打开了 FORMS_ENABLED 才显示）。index.js 连上服务器后调 FORMS.init(...)；关着时 GET /api/forms 是 404，导航不显示。
// 页面上所有来自服务器的文字都用 textContent 放进去，不拼 HTML；不写内联样式（CSP）。
var FORMS=(function(){
  var X=null,ON=false,META=null,FS={},V=null,F=null;
  var ST={provided:"已提供",profile_unconfirmed:"来自我的情况，待你确认",blank:"先空着",empty:"还没填"},SRC={page:"自己填写",assistant:"助手记录",profile:"来自我的情况"};
  function g(i){return document.getElementById(i)}
  function E(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
  function btn(t,c,fn){var b=E("button",c||"ghost",t);b.type="button";b.onclick=fn;return b}
  function uid(){return X.uid()}
  function base(){return "/users/"+uid()+"/form-drafts"}
  function fail(e){X.toast(X.why(e))}
  function init(x){
    X=x;
    return X.api("GET","/forms").then(function(r){
      ON=true;META=r;g("nav-forms").hidden=false;
      g("ask-note").textContent="助手不做税务或在留判断；官方文书只帮你整理资料和写备选稿，由行政书士确认和制作。";
      g("fm-label").textContent=r.sheetLabel;
      var box=g("fm-forms");box.textContent="";
      r.forms.forEach(function(f){var c=E("div","card");c.appendChild(E("b",null,f.ja));c.appendChild(E("small",null,f.zh+"　提交到："+f.office));
        if(!f.verified)c.appendChild(E("small",null,f.unverifiedNote));
        c.appendChild(btn("开始整理这份","act fm-new",function(){X.api("POST",base(),{formId:f.id}).then(function(v){return open(v.id,v)}).catch(fail)}));box.appendChild(c)});
      return list();
    },function(){ON=false});
  }
  function list(){
    if(!ON)return Promise.resolve();
    return X.api("GET",base()).then(function(l){var box=g("fm-drafts");box.textContent="";
      if(!l.length)box.appendChild(E("small",null,"还没有草稿。"));
      l.forEach(function(d){var r=E("div","row fm-d");r.appendChild(E("span",null,d.ja+"　"+String(d.updatedAt).slice(0,10)+"　已填 "+d.filled+" 栏"));r.appendChild(btn("打开","ghost",function(){open(d.id).catch(fail)}));box.appendChild(r)})});
  }
  function formOf(id){return FS[id]?Promise.resolve(FS[id]):X.api("GET","/forms/"+id).then(function(f){FS[id]=f;return f})}
  function open(id,v){
    return (v?Promise.resolve(v):X.api("GET",base()+"/"+id)).then(function(v){return formOf(v.formId).then(function(f){V=v;F=f;draw();location.hash="#forms";var h=g("fm-h");if(h)h.focus()})});
  }
  // 按版本改；版本旧了（另一台设备改过）读回最新的重画，请用户再改一次
  function patch(b,ok){
    b.version=V.version;
    return X.api("PATCH",base()+"/"+V.id,b).then(function(v){V=v;draw();X.toast(ok||"已保存");list()},function(e){
      if(e.status===409&&e.body&&e.body.current){V=e.body.current;draw()}X.toast(X.why(e))});
  }
  function fieldRow(f){
    var v=V.values[f.key]||{},row=E("div","fm-f"),id="fm-"+f.key;
    var lb=E("label");lb.htmlFor=id;lb.appendChild(E("b",null,f.ja));lb.appendChild(E("span","muted"," "+f.zh));if(f.unsure)lb.appendChild(E("span","tag","待核实"));row.appendChild(lb);
    row.appendChild(E("small",null,f.explain));
    if(f.type==="sensitive"){row.appendChild(E("p","fm-paper",F.paperText));return row}
    if(f.type==="judgment"){row.appendChild(judgment(f));return row}
    var inp=E(f.input==="textarea"?"textarea":f.input==="select"?"select":"input");inp.id=id;
    if(f.input==="select"){inp.appendChild(E("option",null,""));f.options.forEach(function(o){inp.appendChild(E("option",null,o))})}
    if(f.input==="date")inp.type="date";
    inp.value=v.v||"";row.appendChild(inp);
    row.appendChild(E("small","fm-st","状态："+(ST[v.status]||"")+(v.src?"（"+SRC[v.src]+"）":"")+(v.reason?"：“"+v.reason+"”":"")));
    var rs=E("input");rs.id=id+"-r";rs.placeholder="不确定时写下理由，再点“先空着”";rs.setAttribute("aria-label",f.ja+"：先空着的理由");
    var r=E("div","row");
    r.appendChild(btn("保存","act",function(){var o={};o[f.key]=inp.value.trim()?{value:inp.value}:null;patch({values:o})}));
    if(v.status==="profile_unconfirmed")r.appendChild(btn("没错，确认","ghost fm-confirm",function(){var o={};o[f.key]={confirm:true};patch({values:o})}));
    r.appendChild(btn("先空着","ghost",function(){var o={};o[f.key]={blank:true,reason:rs.value};patch({values:o})}));
    row.appendChild(rs);row.appendChild(r);return row;
  }
  function judgment(f){
    var j=V.judgment[f.key],box=E("div","fm-j");
    // 自己先回答的问题
    var fs=E("fieldset"),ins=[];fs.appendChild(E("legend",null,"自己先回答这些问题（可以不答，也可以让助手问你）"));
    f.ask.forEach(function(q,i){var l=E("label",null,q),t=E("input");t.value=(V.asks[f.key]||[])[i]||"";l.appendChild(t);ins.push(t);fs.appendChild(l)});
    fs.appendChild(btn("保存回答","ghost",function(){var o={};o[f.key]=ins.map(function(t){return t.value});patch({asks:o})}));box.appendChild(fs);
    if(!j){box.appendChild(E("p","muted","这一栏需要专业判断：请让助手问你几个问题后写几个写法交行政书士。"));
      box.appendChild(btn("让助手问我","act",function(){X.ask("请帮我准备“"+F.ja+"”的“"+f.ja+"”这一栏：先问我需要的事实。")}));return box}
    // 事实：用户勾“是我说的”
    var fl=E("fieldset"),cbs=[];fl.appendChild(E("legend",null,"助手记下的事实（请勾选你确实说过的）"));
    j.facts.forEach(function(x,i){var l=E("label","check"),c=E("input");c.type="checkbox";c.checked=x.ok;cbs.push(c);l.appendChild(c);l.appendChild(document.createTextNode("是我说的："+x.text));fl.appendChild(l)});
    if(j.gaps.length)fl.appendChild(E("p","muted","缺的事实："+j.gaps.join("；")));
    fl.appendChild(btn("保存勾选","ghost",function(){var o={};o[f.key]=cbs.map(function(c,i){return c.checked?i:-1}).filter(function(i){return i>=0});patch({factsOk:o})}));box.appendChild(fl);
    // 写法：确认之前只给思路、要点、依据的事实和用到的数字
    var op=E("fieldset");op.appendChild(E("legend",null,"助手写的 "+j.options.length+" 个写法：挑一个更喜欢的（顺序是助手写的先后，不代表好坏）"));
    if(j.incomplete)op.appendChild(E("p","notice","写法还没写完：至少要有 2 个才能交给行政书士，请让助手再写一个。"));
    var cm=E("textarea");cm.value=j.comment||"";cm.id="fm-c-"+f.key;
    j.options.forEach(function(o){var c=E("div","card fm-o"),l=E("label","check"),r=E("input");r.type="radio";r.name="fm-p-"+f.key;r.value=o.n;r.checked=j.pick===o.n;
      l.appendChild(r);l.appendChild(document.createTextNode("写法"+o.n+"（思路）："+o.approach));c.appendChild(l);
      c.appendChild(E("small",null,"长处："+o.strengths+"　要注意："+o.risks));
      var ul=E("ul");o.points.forEach(function(p){ul.appendChild(E("li",null,p))});c.appendChild(ul);
      o.factsUsed.forEach(function(u){c.appendChild(E("small",null,"第"+u.n+"句依据的事实（你说的）："+u.facts.join("；")))});
      c.appendChild(E("small",null,"用到的数字："+(o.numbersUsed.length?o.numbersUsed.join("、"):"无")));
      if(o.ja){c.appendChild(E("pre","fm-txt",o.ja));c.appendChild(E("pre","fm-txt",o.zh))}
      c.appendChild(btn("按我的意见重写这个写法","ghost",function(){X.ask("请按我的意见重写“"+f.ja+"”的第"+o.n+"个写法（replaceN: "+o.n+"）："+(cm.value||""))}));
      op.appendChild(c)});
    var cl=E("label",null,"我的意见（可选，会一起交给行政书士）");cl.htmlFor=cm.id;op.appendChild(cl);op.appendChild(cm);
    op.appendChild(btn("保存选择","act",function(){var s=op.querySelector("input[type=radio]:checked"),o={};o[f.key]={pick:s?+s.value:null,comment:cm.value};patch({picks:o})}));
    box.appendChild(op);return box;
  }
  function fja(k){var x=F.fields.filter(function(y){return y.key===k})[0];return x?x.ja:k}
  function draw(){
    var box=g("fm-edit");box.hidden=false;box.textContent="";
    var h=E("h2",null,F.ja+"（"+F.zh+"）");h.id="fm-h";h.tabIndex=-1;box.appendChild(h);
    var lab=E("p","notice",F.sheetLabel);lab.setAttribute("role","note");box.appendChild(lab);
    if(!F.verified)box.appendChild(E("p","muted",F.unverifiedNote));
    box.appendChild(E("p","muted","提交到："+F.office+"。纸面上填写的部分："+F.paperOnly.join("、")));
    if(V.checks.length){var ck=E("ul","fm-checks");V.checks.forEach(function(c){ck.appendChild(E("li",null,c))});box.appendChild(E("b",null,"请核对"));box.appendChild(ck)}
    V.reviews.forEach(function(r){var c=E("div","card fm-rv");
      if(!r.confirmed){c.appendChild(E("small",null,"已交给 "+r.provider+"（"+String(r.takenAt).slice(0,10)+"），等对方核对"));box.appendChild(c);return}
      c.appendChild(E("b",null,"经行政书士【"+r.by.name+"】确认（"+String(r.confirmedAt).slice(0,10)+"）"));
      if(r.changed.length)c.appendChild(E("p","notice","确认之后你又改过："+r.changed.map(fja).join("、")+"，这几栏未经确认。"));
      if(r.note)c.appendChild(E("small",null,"备注："+r.note));
      Object.keys(r.judgment||{}).forEach(function(k){var x=r.judgment[k];if(x.status==="confirmed"&&x.text){c.appendChild(E("small",null,fja(k)+"（确认后的全文）"));c.appendChild(E("pre","fm-txt",x.text))}else if(x.status==="todo")c.appendChild(E("small",null,fja(k)+"：行政书士标为待补全，还没有确认后的文字"+(x.note?"（备注："+x.note+"）":"")))});
      box.appendChild(c)});
    F.sections.forEach(function(s){box.appendChild(E("h3",null,s.ja+"（"+s.zh+"）"));F.fields.filter(function(f){return f.section===s.id}).forEach(function(f){box.appendChild(fieldRow(f))})});
    var r=E("div","row");
    r.appendChild(btn("下载基础资料表","ghost",function(){var a=E("a");a.href=URL.createObjectURL(new Blob([V.sheet],{type:"text/plain;charset=utf-8"}));a.download="基础资料表-"+F.ja+".txt";document.body.appendChild(a);a.click();setTimeout(function(){a.remove();URL.revokeObjectURL(a.href)},1000)}));
    r.appendChild(btn("交给行政书士确认","act fm-hand",function(){
      var js=F.fields.filter(function(f){return f.type==="judgment"&&V.judgment[f.key]});
      if(js.some(function(f){return V.judgment[f.key].incomplete})){X.toast("写法还没写完：每一栏至少要有 2 个写法");return}
      var n=Object.keys(V.values).filter(function(k){return V.values[k].status==="provided"}).length;
      X.attach({draftId:V.id,version:V.version,ja:F.ja,lines:[F.ja+"（"+F.zh+"）的基础资料：已提供 "+n+" 栏"].concat(js.map(function(f){var j=V.judgment[f.key];return f.ja+"：助手写的 "+j.options.length+" 个写法、事实 "+j.facts.length+" 条"+(j.pick?"，你选了第 "+j.pick+" 个":"")+(j.comment?"，意见："+j.comment:"")}),["敏感的栏（在留卡号、护照号等）不发送，由本人或行政书士在纸面上填写。"])})}));
    r.appendChild(btn("删除这份","ghost",function(){if(!window.confirm("删除这份文书准备？已经发给行政书士的那份不受影响。"))return;X.api("DELETE",base()+"/"+V.id).then(function(){g("fm-edit").hidden=true;V=null;return list()}).catch(fail)}));
    box.appendChild(r);
  }
  function refresh(){if(!ON)return;list().catch(function(){});if(V)X.api("GET",base()+"/"+V.id).then(function(v){V=v;draw()},function(){})}
  return {init:init,open:open,refresh:refresh,on:function(){return ON}};
})();
