'use strict';

function normalize(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function globMatches(pattern, filePath) {
  const escaped = normalize(pattern)
    .replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
    .replace(/\*\*/g, ':::DOUBLE_STAR:::')
    .replace(/\*/g, '[^/]*')
    .replace(/:::DOUBLE_STAR:::\//g, '(?:.*/)?')
    .replace(/:::DOUBLE_STAR:::/g, '.*');
  return new RegExp(`^${escaped}$`).test(normalize(filePath));
}

module.exports = { normalize, globMatches };
