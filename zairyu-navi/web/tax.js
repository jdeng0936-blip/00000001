/* 在留导航 网页端：每年的税务（“提醒”页的确定申告一块，和 4-5“年末调整和确定申告”、4-4“住民税和扶养扣除”任务页里的说明）。用到时才加载（首页的大小有预算）。
   日期、一般条件、说明的文字都由服务器给（GET /users/:id/tax-skip，引擎的 taxYear、taxDoneWarn），这里不判断要不要申告：
   - “我今年不用申告，别再提醒这件事”是用户自己的选择，只管这一次，可以改回来（1月1日到3月15日）；
   - 任务标过完成的，写明是哪一次的；以前的一次给“这一次也办完了”（只改完成日期，不再加经验；10月到3月15日才给）；
   - 4-4 写明标完成停不了每年 6 月的住民税提醒。
   draw(kind,box,fn)：rem 是“提醒”页的一块，node、jumin 是 4-5、4-4 任务页里的一段；fn 是画好了（或读不出来）以后调的。
   用到 index.js 里的全局函数（el、$、toast、keepFocus、ymdText、setDoneOn、VIEW、LGH）；文字一律 textContent。 */
(function(){
  var C=null,wait=[]; // C：{ v：读的时候的 VIEW, t：服务器给的 }。页面重新读过路线以后（VIEW 换了）再读一次
  function path(){return "/users/"+LGH.uid()+"/tax-skip"}
  function load(fn){
    if(C&&C.v===VIEW){fn(C.t);return}
    wait.push(fn);if(wait.length>1)return;
    var v=VIEW,end=function(t){if(t)C={v:v,t:t};var w=wait;wait=[];w.forEach(function(f){f(t)})};
    LGH.api("GET",path()).then(function(t){end(t)},function(){end(null)});
  }
  function btn(text,k,id,fn){var b=el("button","ghost",text);b.type="button";b.setAttribute("data-k",k);if(id)b.id=id;b.onclick=function(){b.disabled=true;fn()};return b}
  // 改完重新读一遍；改不成（日期对不上、连不上）时说原因，也重新读
  function skip(on,due){LGH.api("PUT",path(),{on:on,due:due}).then(function(){toast(on?"好的，这一次的确定申告不再提醒你":"已改回来，照常提醒你确定申告")},function(e){toast("没有改成："+LGH.why(e))}).then(LGH.refresh)}
  function done(box,t){
    if(t.doneNow){var p=el("p","lead","任务“年末调整和确定申告”标了完成（"+ymdText(t.doneOn)+"），所以"+t.income+"的年末调整和确定申告（"+t.dueText+"截止）都不再提醒；"+t.nextFrom+"起算下一次，会再提醒。"+(t.near?"还要做确定申告的话，在这个任务里点“取消完成”。":"办完的其实是"+t.last+"的，把标记完成的日期改成"+t.lastDueText+"，"+t.income+"的就照常提醒。"));p.setAttribute("data-tax","now");box.appendChild(p);return}
    // 3月16日到9月30日：下一次的两件都还没开始办，不给“这一次也办完了”（点了会把秋天和第二年3月的提醒都停掉）
    if(!t.near){var w=el("p","lead","任务“年末调整和确定申告”标过完成"+(t.doneOn?"（"+ymdText(t.doneOn)+"）":"（没有日期）")+(t.doneLast?"，算的是"+t.last+"的，已经算办完，不用再点":"")+"。"+t.income+"的年末调整和确定申告到秋天会照常提醒，到时候再来这里标。");w.setAttribute("data-tax","wait");box.appendChild(w);return}
    var q=el("p","lead","任务“年末调整和确定申告”以前标过完成"+(t.doneOn?"（"+ymdText(t.doneOn)+"）":"（没有日期）")+"。这两件每年都有，"+t.income+"的照样会提醒。"+t.doneWarn);q.setAttribute("data-tax","again");box.appendChild(q);
    box.appendChild(btn("这一次也办完了","tax-again","",function(){setDoneOn("4-5",VIEW.today)}));
  }
  function rem(box,t){
    box.appendChild(el("h3",null,"确定申告（"+t.income+"，"+t.dueText+"截止）"));
    if(t.doneNow||t.doneAgain){done(box,t);if(t.doneNow)return}
    if(!t.open)return;
    if(t.muted){
      box.appendChild(el("p","lead","你选了“我今年不用申告”：不再提醒你"+t.income+"的确定申告（"+t.incomeText+"）。只管这一次，明年到时候还会再提醒；别的提醒照旧。"));
      box.appendChild(btn("改回来，继续提醒我","tax-btn","tax-undo",function(){skip(false,t.due)}));return;
    }
    box.appendChild(el("p","lead","下面是一般的规定，不是对你个人的判断；只列了常见的几种，全部情形看国税厅的页面。要不要申告拿不准，请问税务署或税理士。"));
    var ul=el("ul","tax-info");t.info.rows.forEach(function(x){var li=el("li");li.appendChild(el("b",null,x.key+"："));li.appendChild(document.createTextNode(x.text));ul.appendChild(li)});box.appendChild(ul);
    var s=el("div","src","依据：");t.info.src.forEach(function(x,i){if(!/^https:\/\//.test(x.url))return;if(i)s.appendChild(document.createTextNode("、"));var a=el("a",null,x.title);a.href=x.url;a.target="_blank";a.rel="noopener";s.appendChild(a)});box.appendChild(s);
    box.appendChild(btn("我今年不用申告，别再提醒这件事","tax-btn","tax-skip",function(){skip(true,t.due)}));
    box.appendChild(el("p","lead","只管这一次，明年到时候还会再提醒；别的提醒不受影响。拿不准的先不要点。"));
  }
  window.ZTax={draw:function(kind,box,fn){load(function(t){
    keepFocus(function(){
      box.textContent=t?"":"税务提醒的说明没有读出来，请刷新。";
      if(t&&kind==="jumin"){box.hidden=!t.juminNote;box.textContent=t.juminNote}
      else if(t&&kind==="rem")rem(box,t);else if(t){if(t.done)done(box,t);else box.appendChild(el("p","lead",t.doneWarn))}
    });
    if(fn)fn();
  })}};
})();
