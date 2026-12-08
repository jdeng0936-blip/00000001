/* 在留导航 网页端：多方案比较的显示（目标页、选方案用；打开时才加载，首页的大小有预算）。
   数据全由服务器算好（GET /api/users/:id/compare/:kind，见 src/compare.js），这里只负责画：不排序、不判断、不内嵌规则。
   手机上是一张张卡片，宽屏（900px 以上）用 CSS 排成一张表；文字一律 textContent。
   用语（docs/design-options.md）：只写“按你选的重点排序”“保持原来的顺序”，不写排名、推荐一类的话（test/web-pages.test.js 查这个文件）。 */
(function(){
  function el(tag,cls,txt){var e=document.createElement(tag);if(cls)e.className=cls;if(txt!=null)e.textContent=txt;return e}
  var OPEN={}; // 每种比较“展开全部”的状态（只在这台设备、这次打开页面时记）
  var PRI=[["cost","省钱"],["fast","快"],["easy","省事"],["safe","稳妥可靠"],["family","家人"],["jp","日语压力小"],["flex","灵活可回头"]];
  function linkTo(box,x){if(!x||!/^https:\/\//.test(x[1]))return;var a=el("a","src-link",x[0]);a.href=x[1];a.target="_blank";a.rel="noopener";box.appendChild(a)}
  // skip：这张卡片底部“来源”里已经有的链接（同一个地址不在每一行再重复一遍，手机上卡片太长）
  function cell(c,basis,skip){
    var dd=el("dd");if(!c){dd.textContent="无资料";return dd}
    dd.appendChild(el("span",null,c.text));
    if(c.note)dd.appendChild(el("small","cmp-note",c.note));
    if(c.node&&c.row)dd.appendChild(el("small","cmp-note","（"+c.node+"“"+c.row+"”）"));
    // 依据用文字标出来（不只靠颜色）
    dd.appendChild(el("small","basis basis-"+c.basis,(basis&&basis[c.basis])||c.basis));
    // 每个链接单独一行（CSS 的 .cmp-row dd .src-link），几个链接不会连成一串
    (c.links||[]).forEach(function(x){if(!skip||skip.indexOf(x&&x[1])<0)linkTo(dd,x)});
    return dd;
  }
  // view：服务器给的比较；opts.onBy(新的重点列表, 按钮的 data-k)：换一种排法（服务器重新排，页面不自己排）；opts.focus：重画后焦点放回的按钮
  function draw(box,view,opts){
    opts=opts||{};box.textContent="";
    var id="cmp-"+view.kind,sec=el("section","cmp");sec.setAttribute("aria-labelledby",id+"-h");
    var h=el("h3",null,view.title);h.id=id+"-h";sec.appendChild(h);
    if(view.lead)sec.appendChild(el("p","lead",view.lead));
    var ord=el("p","cmp-order",view.order.text);ord.setAttribute("role","status");sec.appendChild(ord);
    // 临时换排法：按下的是这次排序看的重点（不改“我的情况”里存的）
    if(opts.onBy&&view.kind!=="form-drafts"){
      var row=el("div","row cmp-by"),cur=(view.priorities||[]).slice();row.setAttribute("role","group");row.setAttribute("aria-label","按哪几项重点排（只是这次看，不改“我的情况”）");
      PRI.forEach(function(p){var on=cur.indexOf(p[0])>=0,b=el("button",on?"act":"ghost",p[1]);b.type="button";b.setAttribute("aria-pressed",on?"true":"false");b.setAttribute("data-k",id+"-by-"+p[0]);
        b.onclick=function(){var n=cur.slice(),k=n.indexOf(p[0]);if(k>=0)n.splice(k,1);else n.push(p[0]);opts.onBy(n,b.getAttribute("data-k"))};row.appendChild(b)});
      sec.appendChild(row);
    }
    sec.appendChild(el("p","cmp-legend",view.legend||""));
    var dims=view.dims.concat(view.extraDims||[]),open=!!OPEN[view.kind];
    // 收起时先看：你选的重点、资料可靠程度；没选重点时看前三项和可靠程度
    var first=dims.filter(function(d){return d.mine});if(!first.length)first=dims.slice(0,3);
    var shown=dims.filter(function(d){return open||first.indexOf(d)>=0||d.key==="reliability"}),rest=dims.length-shown.length;
    var n=view.options.length,grid=el("div","cmp-grid"+(n>4?" many":""));grid.style.setProperty("--n",String(Math.max(1,n)));
    view.options.forEach(function(o){
      var a=el("article","cmp-opt"+(o.flags&&o.flags.current?" cur":"")),hh=el("h4",null,o.title);a.appendChild(hh);
      var fl=[];if(o.flags){if(o.flags.current)fl.push(view.kind==="goals"?"你选的打算":"和你现在的身份对应");if(o.flags.unconfirmed)fl.push("能否加分待确认");if(o.flags.pending)fl.push("资料整理中");if(o.flags.notMine)fl.push(o.flags.notMine)}
      a.appendChild(el("p","cmp-flag",fl.join("；")));
      a.appendChild(el("p","cmp-sub",o.sub||""));
      var dl=el("dl");
      var foot=((o.links&&o.links.src)||[]).map(function(x){return x[1]});
      shown.forEach(function(d){var r=el("div","cmp-row"),dt=el("dt",null,d.label);if(d.mine)dt.appendChild(el("span","tag info","你的重点"));r.appendChild(dt);r.appendChild(cell(o.cells[d.key],view.basisLabels,foot));dl.appendChild(r)});
      a.appendChild(dl);
      var ft=el("div","cmp-foot");
      ((o.links&&o.links.src)||[]).forEach(function(x){linkTo(ft,["来源："+x[0],x[1]])});
      ((o.links&&o.links.nodes)||[]).forEach(function(nid){var t=el("a",null,"看任务 "+nid);t.href="#route";t.onclick=function(){if(window.openNode)openNode(nid)};ft.appendChild(t)});
      if(o.links&&o.links.provider){var pv=el("a",null,o.links.provider.label||"找行政书士问个别情况");pv.href="#providers?cat="+o.links.provider.category;ft.appendChild(pv)}
      a.appendChild(ft);
      // 宽屏时各张卡片的行对齐（CSS 的 subgrid）：标题、标记、说明、每一行、底部
      a.style.gridRow="span "+(4+shown.length);dl.style.gridRow="span "+shown.length;
      grid.appendChild(a);
    });
    var wrap=el("div","tw cmp-tw");wrap.appendChild(grid);sec.appendChild(wrap);
    if(rest>0||open){var t=el("button","ghost",open?"收起，只看重点":"展开全部（"+dims.length+"项）");t.type="button";t.setAttribute("aria-expanded",open?"true":"false");t.setAttribute("data-k",id+"-more");
      t.onclick=function(){OPEN[view.kind]=!open;draw(box,view,Object.assign({},opts,{focus:id+"-more"}))};sec.appendChild(t)}
    if(view.note)sec.appendChild(el("p","lead",view.note));
    sec.appendChild(el("p","notice",view.disclaimer||""));
    box.appendChild(sec);
    if(opts.focus){var f=box.querySelector('[data-k="'+opts.focus+'"]');if(f)f.focus({preventScroll:true})}
  }
  window.ZNCompare={draw:draw};
})();
