import zlib from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_XML_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&');
}

function findEocdOffset(buffer) {
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      return i;
    }
  }
  return -1;
}

/**
 * Extracts selected UTF-8 entries from a standard PKZIP (.docx) Buffer using built-in zlib.
 */
export function extractDocxXmlEntries(inputBuffer, targetNames = ['word/document.xml', 'word/styles.xml']) {
  const buffer = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer || '');
  if (buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error('不是有效的 DOCX（ZIP）文件');
  }
  const eocdOffset = findEocdOffset(buffer);
  if (eocdOffset < 0) {
    throw new Error('DOCX 文件结构损坏：未找到压缩目录结尾标记');
  }
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buffer.length) {
    throw new Error('DOCX 文件结构损坏：压缩目录越界');
  }

  const wanted = new Set(targetNames);
  const results = new Map();
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  while (cursor + 46 <= cdEnd) {
    if (buffer.readUInt32LE(cursor) !== CD_SIG) break;
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const lfhOffset = buffer.readUInt32LE(cursor + 42);
    const entryName = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!wanted.has(entryName)) continue;
    if (uncompressedSize > MAX_XML_UNCOMPRESSED_BYTES) {
      throw new Error(`DOCX 内部 XML 超过大小限制：${entryName}`);
    }
    if (lfhOffset + 30 > buffer.length || buffer.readUInt32LE(lfhOffset) !== LFH_SIG) {
      throw new Error(`DOCX 文件条目头损坏：${entryName}`);
    }
    const lfhNameLen = buffer.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buffer.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`DOCX 条目数据截断：${entryName}`);
    }

    const slice = buffer.subarray(dataStart, dataEnd);
    let rawXmlBuffer;
    if (method === 0) {
      rawXmlBuffer = slice;
    } else if (method === 8) {
      rawXmlBuffer = zlib.inflateRawSync(slice, { maxOutputLength: MAX_XML_UNCOMPRESSED_BYTES });
    } else {
      throw new Error(`DOCX 使用了不支持的压缩方式 (${method})：${entryName}`);
    }
    results.set(entryName, rawXmlBuffer.toString('utf8'));
  }

  return results;
}

function parseStyleHeadingLevels(stylesXml) {
  const levels = new Map();
  if (!stylesXml) return levels;
  const styleBlockRe = /<w:style\b[^>]*\bw:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g;
  for (const match of stylesXml.matchAll(styleBlockRe)) {
    const styleId = decodeXmlEntities(match[1]);
    const body = match[2] || '';
    const outlineMatch = /<w:outlineLvl\b[^>]*\bw:val="(\d+)"/i.exec(body);
    if (outlineMatch) {
      const lvl = Number(outlineMatch[1]);
      if (lvl >= 0 && lvl <= 3) {
        levels.set(styleId, lvl + 1);
        continue;
      }
    }
    const nameMatch = /<w:name\b[^>]*\bw:val="([^"]+)"/i.exec(body);
    const name = String(nameMatch?.[1] || '').toLowerCase();
    const hMatch = /(?:heading|标题)\s*([1-4])/i.exec(name);
    if (hMatch) {
      levels.set(styleId, Number(hMatch[1]));
    } else if (name === 'title' || name === '标题') {
      levels.set(styleId, 1);
    }
  }
  return levels;
}

function extractParagraphData(paraXml, styleHeadingLevels) {
  const pPrMatch = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/.exec(paraXml);
  const pPr = pPrMatch ? pPrMatch[1] : '';

  let headingLevel = 0;
  const outlineMatch = /<w:outlineLvl\b[^>]*\bw:val="(\d+)"/i.exec(pPr);
  if (outlineMatch) {
    const val = Number(outlineMatch[1]);
    if (val >= 0 && val <= 3) headingLevel = val + 1;
  }
  if (!headingLevel) {
    const styleMatch = /<w:pStyle\b[^>]*\bw:val="([^"]+)"/i.exec(pPr);
    const styleId = styleMatch ? decodeXmlEntities(styleMatch[1]) : '';
    if (styleId) {
      if (styleHeadingLevels.has(styleId)) {
        headingLevel = styleHeadingLevels.get(styleId);
      } else {
        const directH = /^(?:Heading|标题)([1-4])$/i.exec(styleId);
        if (directH) headingLevel = Number(directH[1]);
      }
    }
  }

  // Extract inline text tokens while preserving line breaks and tabs cleanly.
  const tokenRe = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>/g;
  const parts = [];
  for (const tok of paraXml.matchAll(tokenRe)) {
    if (tok[1] !== undefined) {
      parts.push(decodeXmlEntities(tok[1]));
    } else if (tok[2] === 'tab') {
      parts.push(' ');
    } else if (tok[2] === 'br' || tok[2] === 'cr') {
      parts.push('\n');
    }
  }
  const text = parts
    .join('')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .trim();

  return { headingLevel, text };
}

function findMatchingTagEnd(xml, startTagIdx, openTagPrefix, closeTag) {
  let depth = 0;
  let pos = startTagIdx;
  while (pos < xml.length) {
    const nextOpen = xml.indexOf(openTagPrefix, pos);
    const nextClose = xml.indexOf(closeTag, pos);
    if (nextClose === -1) return xml.length;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      const afterPrefix = xml[nextOpen + openTagPrefix.length];
      if (afterPrefix === '>' || /\s/.test(afterPrefix)) {
        const tagClose = xml.indexOf('>', nextOpen);
        if (tagClose !== -1 && xml[tagClose - 1] !== '/') {
          depth += 1;
        }
        pos = tagClose !== -1 ? tagClose + 1 : nextOpen + openTagPrefix.length;
        continue;
      }
      pos = nextOpen + openTagPrefix.length;
      continue;
    }
    depth -= 1;
    pos = nextClose + closeTag.length;
    if (depth <= 0) return pos;
  }
  return xml.length;
}

function extractTopLevelBlocks(bodyXml) {
  const blocks = [];
  let cursor = 0;
  while (cursor < bodyXml.length) {
    const nextP = bodyXml.indexOf('<w:p', cursor);
    const nextTbl = bodyXml.indexOf('<w:tbl', cursor);
    if (nextP === -1 && nextTbl === -1) break;

    const useTbl = nextTbl !== -1 && (nextP === -1 || nextTbl < nextP);
    if (useTbl) {
      const ch = bodyXml[nextTbl + 6];
      if (ch !== '>' && !/\s/.test(ch)) {
        cursor = nextTbl + 6;
        continue;
      }
      const end = findMatchingTagEnd(bodyXml, nextTbl, '<w:tbl', '</w:tbl>');
      blocks.push({ type: 'tbl', xml: bodyXml.slice(nextTbl, end) });
      cursor = end;
    } else {
      const ch = bodyXml[nextP + 4];
      if (ch !== '>' && !/\s/.test(ch)) {
        cursor = nextP + 4;
        continue;
      }
      const tagEnd = bodyXml.indexOf('>', nextP);
      if (tagEnd !== -1 && bodyXml[tagEnd - 1] === '/') {
        cursor = tagEnd + 1;
        continue;
      }
      const end = findMatchingTagEnd(bodyXml, nextP, '<w:p', '</w:p>');
      blocks.push({ type: 'p', xml: bodyXml.slice(nextP, end) });
      cursor = end;
    }
  }
  return blocks;
}

function extractTableLines(tblXml, styleHeadingLevels) {
  const rowLines = [];
  const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
  for (const rowMatch of tblXml.matchAll(rowRe)) {
    const rowBody = rowMatch[1] || '';
    const cellTexts = [];
    const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
    for (const cellMatch of rowBody.matchAll(cellRe)) {
      const cellBody = cellMatch[1] || '';
      const cellParas = [];
      for (const pMatch of cellBody.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
        const parsed = extractParagraphData(pMatch[0], styleHeadingLevels);
        if (parsed.text) cellParas.push(parsed.text);
      }
      const joined = cellParas.join(' ').trim();
      if (joined) cellTexts.push(joined);
    }
    const line = cellTexts.join(' | ').trim();
    if (line) rowLines.push(`- ${line}`);
  }
  return rowLines;
}

/**
 * Converts a .docx Buffer into structured Markdown preserving Word outline levels,
 * heading styles, visual "▍" section prefixes, and table rows.
 */
export function parseDocxBufferToMarkdown(inputBuffer) {
  const entries = extractDocxXmlEntries(inputBuffer, ['word/document.xml', 'word/styles.xml']);
  const docXml = entries.get('word/document.xml');
  if (!docXml) {
    throw new Error('DOCX 文件缺少 word/document.xml 正文');
  }
  const styleHeadingLevels = parseStyleHeadingLevels(entries.get('word/styles.xml') || '');
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(docXml);
  const bodyXml = bodyMatch ? bodyMatch[1] : docXml;

  const blocks = extractTopLevelBlocks(bodyXml);
  const outLines = [];

  for (const block of blocks) {
    if (block.type === 'tbl') {
      outLines.push(...extractTableLines(block.xml, styleHeadingLevels));
      continue;
    }
    const { headingLevel, text } = extractParagraphData(block.xml, styleHeadingLevels);
    if (!text) continue;
    if (headingLevel > 0) {
      outLines.push(`${'#'.repeat(Math.min(4, headingLevel))} ${text}`);
      continue;
    }
    const barHeading = /^▍(.+)$/.exec(text);
    if (barHeading) {
      outLines.push(`## ${barHeading[1].trim()}`);
      continue;
    }
    outLines.push(text);
  }

  return outLines.join('\n').trim();
}
