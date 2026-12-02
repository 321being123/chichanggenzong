(function (root) {
  'use strict';

  var prefixes = ['云弧', '星弦', '松屿', '川辰', '禾沐', '澄湾', '青峦', '望汀', '远岫', '栖谷', '岚庭', '潮屿'];

  function classroomCompanyName(seed, industry, position) {
    var hash = 0;
    for (var i = 0; i < seed.length; i++) hash = (Math.imul(hash, 31) + seed.charCodeAt(i)) >>> 0;
    var prefix = prefixes[(hash + position * 5) % prefixes.length];
    return prefix + industry + '（虚构）';
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = classroomCompanyName;
  else root.classroomCompanyName = classroomCompanyName;
})(typeof window === 'undefined' ? null : window);
