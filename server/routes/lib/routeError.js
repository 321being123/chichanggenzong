'use strict';

// 路由错误统一出口（FIX-20）：
//   · < 500：保留业务语义与稳定错误码；
//   · >= 500：脱敏返回通用提示，严禁向前端透出 SQL/数据库字段/内部堆栈细节。
function respondRouteError(res, error, fallbackMessage = '服务器内部错误，请稍后重试') {
  const status = Number(error && error.status);
  const httpStatus = Number.isInteger(status) && status >= 400 && status < 600 ? status : 500;
  const code = (error && error.code && typeof error.code === 'string') ? error.code : (httpStatus >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST');
  if (httpStatus >= 500) {
    console.error('[route-error]', code, error && error.message ? error.message : error);
    return res.status(httpStatus).json({ error: fallbackMessage, code });
  }
  return res.status(httpStatus).json({
    error: (error && error.message) || fallbackMessage,
    code,
  });
}

module.exports = { respondRouteError };
