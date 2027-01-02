// 本函数也序列化到查看器中，上传非标准扩展名之前先在浏览器内验证文件头。
module.exports = function filmHeader(text) {
  if (text.includes("\0")) return false;
  // 文件头按 Latin-1 探测，UTF-8 的 BOM 在这里仍是三个字节。
  if (text.startsWith("\xEF\xBB\xBF")) text = text.slice(3);
  return /(?:^|[%*])\s*%FS[LT]?[AI]?[^*%]*X\d\dY\d\d\*/i.test(text)
    || /^\s*(?:G92\s+)?M48[ \t]*(?:;[^\r\n]*)?\r?$/im.test(text);
};
