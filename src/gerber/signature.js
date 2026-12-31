// 本函数也序列化到查看器中，上传非标准扩展名之前先在浏览器内验证文件头。
module.exports = function filmHeader(text) {
  if (text.includes("\0")) return false;
  return /(?:^|[%*])\s*%FS[LT]?[AI]?[^*%]*X\d\dY\d\d\*/i.test(text)
    || /^\s*(?:G92\s+)?M48\s*$/im.test(text);
};
