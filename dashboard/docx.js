// Builds a Word (.docx) knowledge-article draft in the browser, with no library.
// kgDocx.build(article, context) returns a Uint8Array holding the file.
// A .docx is a ZIP of XML parts; the parts here are stored uncompressed.
(function (root) {
  var enc = new TextEncoder();
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };

  var crcTable = null;
  function crc32(bytes) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
    }
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function zip(files) {
    var chunks = [], central = [], offset = 0;
    var push = function (arr) { chunks.push(arr); offset += arr.length; };
    var header = function (sig, extra) {
      var b = new Uint8Array(extra), v = new DataView(b.buffer);
      v.setUint32(0, sig, true);
      return { b: b, v: v };
    };
    files.forEach(function (f) {
      var name = enc.encode(f.name), data = enc.encode(f.text), crc = crc32(data), at = offset;
      var local = header(0x04034b50, 30);
      local.v.setUint16(4, 20, true); local.v.setUint16(6, 0x0800, true); local.v.setUint16(8, 0, true);
      local.v.setUint16(10, 0, true); local.v.setUint16(12, 0x21, true);
      local.v.setUint32(14, crc, true); local.v.setUint32(18, data.length, true); local.v.setUint32(22, data.length, true);
      local.v.setUint16(26, name.length, true); local.v.setUint16(28, 0, true);
      push(local.b); push(name); push(data);
      var cd = header(0x02014b50, 46);
      cd.v.setUint16(4, 20, true); cd.v.setUint16(6, 20, true); cd.v.setUint16(8, 0x0800, true); cd.v.setUint16(10, 0, true);
      cd.v.setUint16(12, 0, true); cd.v.setUint16(14, 0x21, true);
      cd.v.setUint32(16, crc, true); cd.v.setUint32(20, data.length, true); cd.v.setUint32(24, data.length, true);
      cd.v.setUint16(28, name.length, true); cd.v.setUint32(42, at, true);
      central.push(cd.b, name);
    });
    var cdStart = offset, cdSize = 0;
    central.forEach(function (c) { cdSize += c.length; push(c); });
    var end = header(0x06054b50, 22);
    end.v.setUint16(8, files.length, true); end.v.setUint16(10, files.length, true);
    end.v.setUint32(12, cdSize, true); end.v.setUint32(16, cdStart, true);
    push(end.b);
    var out = new Uint8Array(offset), pos = 0;
    chunks.forEach(function (c) { out.set(c, pos); pos += c.length; });
    return out;
  }

  function build(article, context) {
    article = article || {}; context = context || {};
    var body = [], links = [], numIds = [];
    var run = function (text, props) { return '<w:r>' + (props ? '<w:rPr>' + props + '</w:rPr>' : '') + '<w:t xml:space="preserve">' + esc(text) + '</w:t></w:r>'; };
    var para = function (inner, pPr) { body.push('<w:p>' + (pPr ? '<w:pPr>' + pPr + '</w:pPr>' : '') + inner + '</w:p>'); };
    var styled = function (style, text) { para(run(text), '<w:pStyle w:val="' + style + '"/>'); };
    var labelled = function (label, text) { para(run(label + ': ', '<w:b/>') + run(text)); };
    var listItem = function (text, numId) { para(run(text), '<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="' + numId + '"/></w:numPr>'); };
    var bullets = function (items) { (items || []).forEach(function (t) { listItem(t, 1); }); };
    var steps = function (items) {
      var id = 2 + numIds.length; numIds.push(id);
      (items || []).forEach(function (t) { listItem(t, id); });
    };
    var link = function (text, url) {
      if (!/^https?:\/\//.test(String(url || ''))) return run(text);
      links.push(url);
      return '<w:hyperlink r:id="rLink' + links.length + '" w:history="1">' + run(text, '<w:rStyle w:val="Hyperlink"/>') + '</w:hyperlink>';
    };

    styled('Title', article.title || 'Knowledge article draft');
    para(run('DRAFT for owner review. Not yet published.', '<w:b/><w:color w:val="9A3412"/>'));
    if (context.owner) labelled('Suggested owner', context.owner);
    if (context.domain) labelled('Domain', context.domain);
    if (context.generated) labelled('Draft generated', context.generated);
    if (context.basis) labelled('Based on', context.basis);
    if (article.audience) labelled('Audience', article.audience);
    if (article.summary) { styled('Heading1', 'Summary'); para(run(article.summary)); }

    (article.sections || []).forEach(function (s) {
      styled('Heading1', s.heading || 'Section');
      (s.blocks || []).forEach(function (b) {
        if (b.type === 'steps') steps(b.items);
        else if (b.type === 'bullets') bullets(b.items);
        else if (b.type === 'note') para(run('Note: ', '<w:b/>') + run(b.text), '<w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="9CA3AF"/></w:pBdr><w:ind w:left="240"/>');
        else para(run(b.text));
      });
    });

    if ((article.open_questions || []).length) {
      styled('Heading1', 'For the article owner to confirm before publishing');
      bullets(article.open_questions);
    }
    if ((article.sources || []).length) {
      styled('Heading1', 'Sources used for this draft');
      article.sources.forEach(function (s) {
        var tail = (s.modified ? ' (last modified ' + s.modified + ')' : '') + (s.used_for ? '. Used for: ' + s.used_for : '');
        para(link(s.name || s.url, s.url) + run(tail), '<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
      });
    }
    if ((context.questions || []).length) {
      styled('Heading1', 'Employee questions this article should answer');
      para(run('Typed to the Moveworks assistant and left without a usable answer. Shown as typed.', '<w:i/>'));
      bullets(context.questions);
    }
    if ((article.keywords || []).length) {
      styled('Heading1', 'Search keywords');
      para(run(article.keywords.join(', ')));
    }

    var W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    var head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    var documentXml = head + '<w:document ' + W + '><w:body>' + body.join('') +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>';
    var font = '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>';
    var heading = function (id, name, size, before, after, level) {
      return '<w:style w:type="paragraph" w:styleId="' + id + '"><w:name w:val="' + name + '"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>' +
        '<w:pPr><w:keepNext/><w:spacing w:before="' + before + '" w:after="' + after + '"/>' + (level == null ? '' : '<w:outlineLvl w:val="' + level + '"/>') + '</w:pPr>' +
        '<w:rPr>' + font + '<w:b/><w:sz w:val="' + size + '"/><w:szCs w:val="' + size + '"/></w:rPr></w:style>';
    };
    var stylesXml = head + '<w:styles ' + W + '><w:docDefaults><w:rPrDefault><w:rPr>' + font + '<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>' +
      '<w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="288" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
      heading('Title', 'Title', 40, 0, 160, null) + heading('Heading1', 'heading 1', 28, 320, 120, 0) +
      '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="80"/></w:pPr></w:style>' +
      '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style></w:styles>';
    var level = function (fmt, text) {
      return '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="' + fmt + '"/><w:lvlText w:val="' + text + '"/><w:lvlJc w:val="left"/>' +
        '<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>' + (fmt === 'bullet' ? '<w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol" w:hint="default"/></w:rPr>' : '') + '</w:lvl>';
    };
    var numberingXml = head + '<w:numbering ' + W + '>' +
      '<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>' + level('bullet', '') + '</w:abstractNum>' +
      '<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>' + level('decimal', '%1.') + '</w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
      numIds.map(function (id) { return '<w:num w:numId="' + id + '"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>'; }).join('') +
      '</w:numbering>';
    var REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    var docRels = head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rStyles" Type="' + REL + '/styles" Target="styles.xml"/>' +
      '<Relationship Id="rNumbering" Type="' + REL + '/numbering" Target="numbering.xml"/>' +
      links.map(function (u, i) { return '<Relationship Id="rLink' + (i + 1) + '" Type="' + REL + '/hyperlink" Target="' + esc(u) + '" TargetMode="External"/>'; }).join('') +
      '</Relationships>';
    var types = head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>';
    var rootRels = head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + REL + '/officeDocument" Target="word/document.xml"/></Relationships>';
    return zip([
      { name: '[Content_Types].xml', text: types },
      { name: '_rels/.rels', text: rootRels },
      { name: 'word/document.xml', text: documentXml },
      { name: 'word/styles.xml', text: stylesXml },
      { name: 'word/numbering.xml', text: numberingXml },
      { name: 'word/_rels/document.xml.rels', text: docRels }
    ]);
  }

  root.kgDocx = { build: build };
})(typeof window !== 'undefined' ? window : globalThis);
