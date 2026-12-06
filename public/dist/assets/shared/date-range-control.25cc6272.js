(function () {
  function validDate(value) {
    var s = String(value || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    if (/^\d{8}$/.test(s) && typeof CoreDate !== 'undefined' && CoreDate.compactDateToIso) {
      return CoreDate.compactDateToIso(s) || '';
    }
    return '';
  }
  function render(options) {
    var id=options.id,start=validDate(options.start),end=validDate(options.end),active=Number(options.activeYears)||0,presets=options.presets||[50,30,20,10,5,3];
    return '<div class="date-range-control" data-date-range="'+id+'"><strong>'+String(options.label||'选择时间')+'</strong>'+
      '<label>开始日期<input type="date" id="'+id+'-start" data-role="start" value="'+start+'"></label><label>结束日期<input type="date" id="'+id+'-end" data-role="end" value="'+end+'"></label>'+
      '<div class="date-range-presets">'+presets.map(function(n){return '<button type="button" data-years="'+n+'" class="'+(active===n?'is-active':'')+'">'+n+'年</button>';}).join('')+'</div></div>';
  }
  function bind(container, options) {
    var root=container.querySelector('[data-date-range="'+options.id+'"]');if(!root)return;
    var start=root.querySelector('[data-role="start"]'),end=root.querySelector('[data-role="end"]');
    function emit(activeYears){if(start.value&&end.value)options.onChange({start:start.value,end:end.value,activeYears:activeYears||0});}
    start.addEventListener('change',function(){emit(0);});end.addEventListener('change',function(){emit(0);});
    // #213：若结束日期为空，点击年份预设时同步回填 end.value，避免 emit() 因 !end.value 静默失效。
    Array.prototype.forEach.call(root.querySelectorAll('[data-years]'),function(button){button.addEventListener('click',function(){var years=Number(button.getAttribute('data-years')),endDate=end.value||CoreDate.todayInZone('Asia/Shanghai'),startDate=CoreDate.subtractYears(endDate,years);if(!startDate)return;if(!end.value)end.value=endDate;start.value=startDate;emit(years);});});
  }
  window.DateRangeControl={render:render,bind:bind};
})();
