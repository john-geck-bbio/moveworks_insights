// Data layer for the Moveworks Knowledge Gaps dashboard.
// One attached file (the Raw Interactions CSV export) is parsed by the loader,
// and every number on the page is worked out from it by the calcs below.
// Field meanings: https://docs.moveworks.com/ai-assistant/assistant-insights/raw-interactions

dash.loader('interactions', {
  description: 'Parses the Moveworks Raw Interactions CSV export (quoted fields may hold commas and line breaks) and drops the User Email and User ID columns.',
  fn: function (ctx) {
    var text = String(ctx.answer == null ? '' : ctx.answer);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    var table = [], rec = [], field = '', quoted = false;
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      if (quoted) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
        } else field += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { rec.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        rec.push(field); field = '';
        if (rec.length > 1 || rec[0] !== '') table.push(rec);
        rec = [];
      } else field += ch;
    }
    if (field !== '' || rec.length) { rec.push(field); table.push(rec); }
    if (!table.length) throw new Error('The export file is empty.');
    var header = table[0].map(function (h) { return h.trim(); });
    ['Timestamp', 'Conversation ID', 'Interaction Type', 'Interaction Content', 'Bot Response',
      'Unsuccessful Plugins', 'Plugin Served', 'Content Item Name', 'Content Item URL', 'Interaction ID'
    ].forEach(function (need) {
      if (header.indexOf(need) < 0) throw new Error('This is not a Raw Interactions export: the "' + need + '" column is missing.');
    });
    var drop = { 'User Email': true, 'User ID': true };
    var columns = header.filter(function (h) { return !drop[h]; });
    var rows = table.slice(1).map(function (r) {
      var o = {};
      header.forEach(function (h, k) { if (!drop[h]) o[h] = r[k] == null ? '' : r[k]; });
      return o;
    });
    return { columns: columns, rows: rows, truncated: false };
  }
});

dash.calc('questions', {
  inputs: ['interactions'],
  title: 'Typed messages with their classification',
  description: 'Every typed message (Interaction Type is Free-form Text) with how it was classified: answered from ServiceNow KB, answered from SharePoint only, weak answer, no article found, or not a knowledge question.',
  fn: function (interactions) {
    var NEGATIVE = /(did not find|didn.t find|could not find|couldn.t find|unable to find|not able to find|no (relevant|specific) (information|results|resources)|I.m unsure how to help|don.t have (enough )?information|did not (return|locate)|couldn.t locate|no results)/i;
    var PASSIVE = { 'Smart Handoff': 1, 'Forms': 1, 'Start Live Agent Chat': 1, 'Enterprise Search': 1 };
    var DOMAINS = { 'n/a': 'Unclassified', 'OTHER': 'Other', 'PROCUREMENT': 'Procurement', 'TRAVEL_AND_EXPENSE': 'Travel & Expense', 'FACILITY': 'Facilities', 'BIOSTATISTICS': 'Biostatistics', 'LEGAL': 'Legal', 'FINANCE': 'Finance', 'PAYROLL': 'Payroll' };
    var nil = function (v) { return v == null || v === '' || v === '<nil>' || v === 'n/a'; };
    var split = function (v) { return nil(v) ? [] : String(v).split(',').map(function (x) { return x.trim(); }).filter(Boolean); };
    var links = function (r) { return String(r['Content Item URL'] || '').match(/https?:\/\/[^,\s]+/g) || []; };
    var isKb = function (u) { return u.indexOf('service-now') >= 0 && u.indexOf('kb_article') >= 0; };
    var clip = function (t, n) { t = String(t || '').split(/\s+/).filter(Boolean).join(' '); return t.length > n ? t.slice(0, n) + '...' : t; };
    var escalation = function (r) {
      var served = split(r['Plugin Served']), content = r['Interaction Content'], kind = r['Interaction Type'];
      if (served.indexOf('Start Live Agent Chat') >= 0 || content === 'Start agent chat') return 'Live agent chat';
      if (served.indexOf('Smart Handoff') >= 0) return 'Smart Handoff';
      if (kind === 'Link Click' && (content === 'GET HELP' || content === 'OTHER HELP')) return 'Get Help click';
      if (kind === 'UI Form Submission' && !nil(r['Ticket Type'])) return 'Ticket form submitted';
      return '';
    };
    var rows = interactions.slice().sort(function (a, b) { return a.Timestamp < b.Timestamp ? -1 : a.Timestamp > b.Timestamp ? 1 : 0; });
    var convs = {};
    rows.forEach(function (r) { (convs[r['Conversation ID']] = convs[r['Conversation ID']] || []).push(r); });
    var out = [];
    rows.forEach(function (r) {
      if (r['Interaction Type'] !== 'Free-form Text') return;
      var cited = links(r), served = split(r['Plugin Served']);
      var searchFailed = split(r['Unsuccessful Plugins']).indexOf('Enterprise Search') >= 0;
      var result;
      if (cited.length) {
        result = NEGATIVE.test(r['Bot Response'] || '') ? 'Weak answer' : cited.some(isKb) ? 'ServiceNow KB' : 'SharePoint only';
      } else if (searchFailed && served.every(function (p) { return PASSIVE[p]; })) result = 'No article found';
      else result = searchFailed ? 'Handled by another plugin' : 'No knowledge search';
      var knowledge = result !== 'Handled by another plugin' && result !== 'No knowledge search';
      var via = '';
      convs[r['Conversation ID']].forEach(function (x) { if (!via && x.Timestamp >= r.Timestamp) via = escalation(x); });
      var day = String(r.Timestamp).slice(0, 10);
      var d = new Date(day + 'T00:00:00Z');
      d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
      var names = String(r['Content Item Name'] || '').split(',');
      var urlCells = String(r['Content Item URL'] || '').split(',');
      var aligned = names.length === urlCells.length;
      var docNames = [];
      urlCells.forEach(function (u, k) { if (/^https?:\/\//.test(u)) docNames.push(aligned ? names[k].trim() : ''); });
      var seen = {}, citedNames = [];
      names.forEach(function (n) { n = n.trim(); if (!nil(n) && !seen[n]) { seen[n] = 1; citedNames.push(n); } });
      out.push({
        id: r['Interaction ID'], conversation: r['Conversation ID'],
        time: String(r.Timestamp).slice(0, 16).replace('T', ' '), date: day, week: d.toISOString().slice(0, 10),
        domain: DOMAINS[r['Conversation Domain']] || r['Conversation Domain'] || 'Unclassified',
        topics: split(r['Conversation Topics']).join(', ') || 'Untagged',
        question: clip(r['Interaction Content'], 500), reply: clip(r['Bot Response'], 700),
        result: result, knowledge: knowledge ? 'Yes' : 'No',
        plugins_served: served.join(', ') || 'None',
        plugins_unsuccessful: split(r['Unsuccessful Plugins']).join(', ') || 'None',
        document_links: cited.length, kb_links: cited.filter(isKb).length,
        cited: clip(citedNames.join('; '), 300) || 'None',
        form_offered: served.indexOf('Forms') >= 0 ? 'Yes' : 'No',
        escalated_via: via || 'No', department: r['User Department'] || '',
        doc_urls: cited.join(' | '), doc_names: docNames.join(' | ')
      });
    });
    return out.reverse();
  }
});

dash.calc('summary', {
  inputs: ['interactions', 'questions'],
  title: 'Knowledge question totals',
  description: 'Headline counts and rates for the whole export period. Percentages are rounded to whole numbers.',
  fn: function (interactions, questions) {
    var pct = function (a, b) { return b ? Math.round(100 * a / b) : 0; };
    var count = function (test) { return questions.filter(test).length; };
    var is = function (result) { return function (q) { return q.result === result; }; };
    var answeredTest = function (q) { return q.result === 'ServiceNow KB' || q.result === 'SharePoint only'; };
    var total = count(function (q) { return q.knowledge === 'Yes'; });
    var snow = count(is('ServiceNow KB')), sp = count(is('SharePoint only'));
    var weak = count(is('Weak answer')), none = count(is('No article found'));
    var answered = snow + sp;
    var escalated = count(function (q) { return answeredTest(q) && q.escalated_via !== 'No'; });
    var stamps = interactions.map(function (r) { return String(r.Timestamp); }).filter(Boolean).sort();
    var kb = {}, other = {}, citations = 0, kbCitations = 0;
    interactions.forEach(function (r) {
      (String(r['Content Item URL'] || '').match(/https?:\/\/[^,\s]+/g) || []).forEach(function (u) {
        citations++;
        if (u.indexOf('service-now') >= 0 && u.indexOf('kb_article') >= 0) { kbCitations++; kb[u.split('sys_id=').pop().slice(0, 32)] = 1; }
        else other[u] = 1;
      });
    });
    return [{
      period_start: (stamps[0] || '').slice(0, 10), period_end: (stamps[stamps.length - 1] || '').slice(0, 10),
      interactions: interactions.length, free_form: questions.length,
      questions: total, snow_kb: snow, sharepoint_only: sp, weak: weak, no_article: none,
      gaps: weak + none, gap_pct: pct(weak + none, total),
      excluded: questions.length - total,
      excluded_other_plugin: count(is('Handled by another plugin')), excluded_no_search: count(is('No knowledge search')),
      answered: answered, answered_pct: pct(answered, total),
      snow_share_of_answered_pct: pct(snow, answered),
      answered_escalated: escalated, answered_escalated_pct: pct(escalated, answered),
      citations: citations, citations_snow_kb: kbCitations,
      kb_articles_cited: Object.keys(kb).length, sharepoint_docs_cited: Object.keys(other).length
    }];
  }
});

dash.calc('weekly', {
  inputs: ['questions'],
  title: 'Knowledge questions by week',
  description: 'How knowledge questions were answered in each week starting Monday (UTC).',
  fn: function (questions) {
    var KEYS = { 'ServiceNow KB': 'snow_kb', 'SharePoint only': 'sharepoint_only', 'Weak answer': 'weak', 'No article found': 'no_article' };
    var groups = {};
    questions.forEach(function (q) {
      if (q.knowledge !== 'Yes') return;
      var g = groups[q.week] = groups[q.week] || { week: q.week, questions: 0, snow_kb: 0, sharepoint_only: 0, weak: 0, no_article: 0 };
      g.questions++; g[KEYS[q.result]]++;
    });
    return Object.keys(groups).sort().map(function (k) {
      var g = groups[k];
      g.gaps = g.weak + g.no_article;
      g.gap_pct = g.questions ? Math.round(100 * g.gaps / g.questions) : 0;
      return g;
    });
  }
});

dash.calc('domains', {
  inputs: ['questions'],
  title: 'Knowledge questions by domain',
  description: 'How knowledge questions were answered in each Moveworks conversation domain.',
  fn: function (questions) {
    var KEYS = { 'ServiceNow KB': 'snow_kb', 'SharePoint only': 'sharepoint_only', 'Weak answer': 'weak', 'No article found': 'no_article' };
    var groups = {};
    questions.forEach(function (q) {
      if (q.knowledge !== 'Yes') return;
      var g = groups[q.domain] = groups[q.domain] || { domain: q.domain, questions: 0, snow_kb: 0, sharepoint_only: 0, weak: 0, no_article: 0 };
      g.questions++; g[KEYS[q.result]]++;
    });
    return Object.keys(groups).map(function (k) {
      var g = groups[k];
      g.gaps = g.weak + g.no_article;
      g.gap_pct = g.questions ? Math.round(100 * g.gaps / g.questions) : 0;
      return g;
    }).sort(function (a, b) { return b.questions - a.questions || (a.domain < b.domain ? -1 : 1); });
  }
});

dash.calc('topics', {
  inputs: ['questions'],
  title: 'Unanswered questions by topic',
  description: 'Moveworks conversation topics with two or more knowledge questions left without a usable answer. A question counts under every topic its conversation is tagged with.',
  fn: function (questions) {
    var KEYS = { 'ServiceNow KB': 'snow_kb', 'SharePoint only': 'sharepoint_only', 'Weak answer': 'weak', 'No article found': 'no_article' };
    var groups = {};
    questions.forEach(function (q) {
      if (q.knowledge !== 'Yes' || q.topics === 'Untagged') return;
      q.topics.split(', ').forEach(function (t) {
        var g = groups[t] = groups[t] || { topic: t, questions: 0, snow_kb: 0, sharepoint_only: 0, weak: 0, no_article: 0 };
        g.questions++; g[KEYS[q.result]]++;
      });
    });
    return Object.keys(groups).map(function (k) {
      var g = groups[k];
      g.gaps = g.weak + g.no_article;
      g.gap_pct = g.questions ? Math.round(100 * g.gaps / g.questions) : 0;
      return g;
    }).filter(function (g) { return g.gaps >= 2; })
      .sort(function (a, b) { return b.gaps - a.gaps || b.questions - a.questions || (a.topic < b.topic ? -1 : 1); });
  }
});

dash.calc('content', {
  inputs: ['questions'],
  title: 'Most cited knowledge documents',
  description: 'The 150 documents cited most often in replies to knowledge questions, with how many of those questions got a weak answer or escalated.',
  fn: function (questions) {
    var docs = {};
    questions.forEach(function (q) {
      if (q.knowledge !== 'Yes' || !q.doc_urls) return;
      var urls = q.doc_urls.split(' | '), names = q.doc_names.split(' | '), seen = {};
      urls.forEach(function (u, k) {
        var d = docs[u] = docs[u] || { url: u, names: {}, questions: 0, weak: 0, escalated: 0 };
        if (names[k]) d.names[names[k]] = (d.names[names[k]] || 0) + 1;
        if (seen[u]) return;
        seen[u] = 1;
        d.questions++;
        if (q.result === 'Weak answer') d.weak++;
        if (q.escalated_via !== 'No') d.escalated++;
      });
    });
    return Object.keys(docs).map(function (u) {
      var d = docs[u], name = '', best = 0;
      Object.keys(d.names).forEach(function (n) { if (d.names[n] > best) { best = d.names[n]; name = n; } });
      if (!name) {
        var m = u.match(/[?&]file=([^&]+)/);
        try { name = m ? decodeURIComponent(m[1]) : 'Title missing in export'; } catch (e) { name = 'Title missing in export'; }
      }
      var source = 'ServiceNow KB';
      if (!(u.indexOf('service-now') >= 0 && u.indexOf('kb_article') >= 0)) {
        var site = u.split('/')[4] || '';
        try { site = decodeURIComponent(site); } catch (e) { /* keep as is */ }
        source = u.indexOf('/sites/') >= 0 && site ? 'SharePoint: ' + site : 'SharePoint';
      }
      return { url: u, name: name, source: source, questions: d.questions, weak: d.weak, escalated: d.escalated,
        escalated_pct: d.questions ? Math.round(100 * d.escalated / d.questions) : 0 };
    }).sort(function (a, b) { return b.questions - a.questions || (a.url < b.url ? -1 : 1); }).slice(0, 150);
  }
});

dash.calc('drill_count', {
  inputs: ['questions'],
  title: 'Rows behind each headline card',
  description: 'Counts the typed messages that meet each headline card’s criteria, so the drill-down list can be checked against the card.',
  fn: function (questions) {
    var answered = function (r) { return r.result === 'ServiceNow KB' || r.result === 'SharePoint only'; };
    var tests = {
      questions: function (r) { return r.knowledge === 'Yes'; },
      answered: answered,
      gaps: function (r) { return r.result === 'Weak answer' || r.result === 'No article found'; },
      snow: function (r) { return r.result === 'ServiceNow KB'; },
      escalated: function (r) { return answered(r) && r.escalated_via !== 'No'; }
    };
    return Object.keys(tests).map(function (card) {
      return { card: card, rows: questions.filter(tests[card]).length };
    });
  }
});

dash.loader('proposals', {
  description: 'Reads the stored article proposals: one row per proposed article with its keyword pattern, assigned question IDs and draft content.',
  fn: function (ctx) {
    var a = ctx.answer;
    if (typeof a === 'string') a = JSON.parse(a);
    if (a && !Array.isArray(a) && Array.isArray(a.rows)) a = a.rows;
    if (!Array.isArray(a)) throw new Error('The proposals file is not a list of proposals.');
    return a;
  }
});

dash.calc('proposals_ranked', {
  inputs: ['proposals', 'questions'],
  title: 'Article proposals ranked by unanswered questions',
  description: 'Matches each unanswered question to at most one article proposal, by the question IDs assigned in the review or by the proposal\u2019s keyword pattern, then ranks proposals by how many questions they would settle.',
  fn: function (proposals, questions) {
    var gaps = questions.filter(function (q) { return q.result === 'Weak answer' || q.result === 'No article found'; });
    var taken = {};
    var set = function (text) { var o = {}; String(text || '').split(' ').forEach(function (id) { if (id) o[id] = 1; }); return o; };
    return proposals.map(function (p) {
      var ids = set(p.ids), skip = set(p.exclude_ids), pattern = null, article = {};
      try { pattern = p.match ? new RegExp(p.match, 'i') : null; } catch (e) { pattern = null; }
      try { article = JSON.parse(p.article_json || '{}'); } catch (e) { article = {}; }
      var matched = gaps.filter(function (q) {
        return !taken[q.id] && !skip[q.id] && (ids[q.id] || (pattern && pattern.test(q.question)));
      });
      var convs = {};
      matched.forEach(function (q) { taken[q.id] = 1; convs[q.conversation] = 1; });
      return {
        key: p.key, title: article.title || p.title, domain: p.domain, owner: p.owner, summary: article.summary || '',
        questions: matched.length,
        escalated: matched.filter(function (q) { return q.escalated_via !== 'No'; }).length,
        conversations: Object.keys(convs).length,
        sources: (article.sources || []).length, to_confirm: (article.open_questions || []).length,
        question_ids: matched.map(function (q) { return q.id; }).join(' ')
      };
    }).sort(function (a, b) { return b.questions - a.questions || (a.key < b.key ? -1 : 1); });
  }
});

dash.calc('proposal_totals', {
  inputs: ['proposals_ranked', 'questions'],
  title: 'Unanswered questions covered by the proposals',
  description: 'How many of the unanswered questions fall under one of the article proposals.',
  fn: function (ranked, questions) {
    var gaps = questions.filter(function (q) { return q.result === 'Weak answer' || q.result === 'No article found'; }).length;
    var covered = ranked.reduce(function (n, r) { return n + r.questions; }, 0);
    return [{ proposals: ranked.length, covered: covered, gaps: gaps, covered_pct: gaps ? Math.round(100 * covered / gaps) : 0 }];
  }
});
