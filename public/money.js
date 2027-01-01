// 「お金」タブ（資金管理）：収入・支出の記録、月ごとの集計、予算。
const NEW_CATEGORY = '__new__';

const $ = (id) => document.getElementById(id);
const yen = (n) => `¥${Math.abs(n).toLocaleString('ja-JP')}`;
const pad = (n) => String(n).padStart(2, '0');
/** 端末の時刻での今日（YYYY-MM-DD）。UTCで作ると朝9時までは前日になってしまう */
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const shiftMonth = (month, by) => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(y, m - 1 + by, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};
/** 「１２，０００円」のような入力も数字として読む。読めなければ null */
function parseYen(text) {
  const half = text.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const digits = half.replace(/[,，\s円¥￥]/g, '');
  return /^\d{1,13}$/.test(digits) && Number(digits) > 0 ? Number(digits) : null;
}

const ERROR_LOG_KEY = 'yorisoi-money-errors';

export function initMoney({ api, toast: showToast }) {
  // エラーのお知らせは、消えたあとも別の画面で見返せるよう、この端末の中に残す（サーバーには送らない）
  const errorLog = {
    list: (() => { try { const v = JSON.parse(localStorage.getItem(ERROR_LOG_KEY) ?? '[]'); return Array.isArray(v) ? v.slice(0, 20) : []; } catch { return []; } })(),
    save() { try { localStorage.setItem(ERROR_LOG_KEY, JSON.stringify(this.list)); } catch { /* 保存できなくても、画面を開いているあいだは見られる */ } },
    add(text) { this.list = [{ at: Date.now(), text: String(text).slice(0, 600) }, ...this.list].slice(0, 20); this.save(); },
    clear() { this.list = []; this.save(); },
  };
  const toast = (message, isError = false) => {
    if (isError) { errorLog.add(message); renderIssues(); }
    showToast(message, isError);
  };

  const state = { month: today().slice(0, 7), data: null, type: 'expense', editing: null, deleteArmed: null };

  function renderCategoryOptions(selected) {
    const names = [...new Set([...(state.data?.categories[state.type] ?? []), ...(selected ? [selected] : [])])];
    const select = $('entry-category');
    select.replaceChildren(
      ...names.map((n) => new Option(n, n)),
      new Option('＋ 新しいカテゴリを作る', NEW_CATEGORY),
    );
    select.value = selected ?? names[0];
    $('entry-category-new-wrap').hidden = true;
  }

  function setType(type, selected) {
    state.type = type;
    document.querySelectorAll('#entry-form .segment button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.type === type)));
    renderCategoryOptions(selected);
  }

  function resetForm() {
    state.editing = null;
    $('entry-title').textContent = '記録する';
    $('entry-submit').textContent = '記録する';
    $('entry-cancel').hidden = true;
    $('entry-amount').value = '';
    $('entry-memo').value = '';
    $('entry-category-new').value = '';
    // 過去の月を見ているときは、その月の日付を入れやすいよう月初にする
    $('entry-date').value = state.month === today().slice(0, 7) ? today() : `${state.month}-01`;
    setType(state.type);
  }

  function startEdit(e) {
    state.editing = e.id;
    $('entry-title').textContent = '記録を直す';
    $('entry-submit').textContent = '直した内容で保存';
    $('entry-cancel').hidden = false;
    setType(e.type, e.category);
    $('entry-amount').value = String(e.amount);
    $('entry-date').value = e.date;
    $('entry-memo').value = e.memo ?? '';
    $('manual').open = true;
    $('manual').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const md = (date) => { const [, m, d] = date.split('-').map(Number); return `${m}/${d}`; };
  /** 今日あと使えるお金（期間の予算から固定費を取り置き、残りを残り日数で割ったもの） */
  function renderPlan() {
    const p = state.data.plan;
    const big = $('plan-today');
    const signed = (n) => `${n < 0 ? '−' : ''}${yen(n)}`;
    $('budget-edit').textContent = p.source === 'manual' ? '予算を変える' : '予算を自分で決める';
    const sourceText = {
      manual: '自分で決めた額',
      income: 'この期間に入った収入から自動',
      estimate: `過去${p.basedOn}期間の収入のうち、一番少ない額から自動`,
      none: '',
    }[p.source];
    $('budget-text').textContent = p.budget === null ? '' : `予算 ${yen(p.budget)}（${sourceText}）`;
    const period = `${md(p.from)}〜${md(p.to)}${p.byPayday ? '（給料日から次の給料日の前日まで）' : '（暦の1か月。「給料日」を決めると、給料日で区切ります）'}`;
    const warn = $('plan-warn');
    if (p.budget === null) {
      big.className = 'plan-today none';
      big.textContent = 'まだ計算できません';
      $('plan-daily').textContent = '収入の記録が足りないため、予算を自動で出せません。銀行の明細か給与明細を読み込むか、下の「予算を自分で決める」で決めてください。';
      warn.hidden = true;
      $('plan-rows').replaceChildren();
    } else {
      big.className = p.todayLeft < 0 ? 'plan-today minus' : 'plan-today';
      big.textContent = signed(p.todayLeft);
      $('plan-daily').textContent = `今日の予算 ${yen(p.daily)}　今日使った額 ${yen(p.spentToday)}　残り${p.daysLeft}日`;
      warn.hidden = p.periodLeft >= 0 && p.todayLeft >= 0;
      warn.textContent = p.periodLeft < 0
        ? `このままだと、次の期間までに ${yen(p.periodLeft)} 足りません。これ以上使うと、収支がマイナスになります。`
        : `今日の予算を ${yen(p.todayLeft)} 超えています。超えた分は、明日からの1日の予算が減ります。`;
      const rows = [['期間の予算', p.budget], ['固定費（払った分）', -p.fixedPaid], ['固定費（これから払う見込み）', -p.fixedUpcoming], ['固定費以外で使った額', -p.spent], ['期間の終わりまでに使える残り', p.periodLeft]];
      $('plan-rows').replaceChildren(...rows.flatMap(([name, amount], i) => {
        const dt = document.createElement('dt');
        dt.textContent = name;
        const dd = document.createElement('dd');
        dd.textContent = signed(amount);
        if (i === rows.length - 1) { dt.className = 'strong'; dd.className = 'strong'; }
        return [dt, dd];
      }));
    }
    $('plan-fresh').textContent = `期間: ${period}。${p.lastExpenseDate ? `支出は ${md(p.lastExpenseDate)} の分まで記録されています。それより後に使ったお金は、明細を読み込むか手で記録するまで、ここに反映されません。` : '支出の記録がまだありません。'}固定費は「住まい・水道光熱・通信・サブスク」で、過去3期間の一番多い額を見込んでいます。`;
  }

  /** ITOUCentral に渡している金額（今の期間の 収入 − 固定費 − 生活費の予想）と、その内訳 */
  function renderSurplus() {
    const s = state.data.surplus;
    const card = $('surplus-card');
    if (!s) { card.hidden = true; return; }
    card.hidden = false;
    const signed = (n) => `${n < 0 ? '−' : ''}${yen(n)}`;
    $('surplus-amount').textContent = s.amount === null ? '　まだ出せません' : `　${signed(s.amount)}`;
    const shared = state.data.surplusShared ? 'ITOUCentral の料金提案には、この金額と期間だけを渡しています（内訳は渡しません）。' : '';
    $('surplus-note').textContent = `${md(s.from)}〜${md(s.to)} の、収入 − 固定費 − 生活費の予想です。${shared}${s.amount === null ? `${s.reason}。` : s.amount < 0 ? 'マイナスなので、ITOUCentral では 0 円として扱われます。' : ''}`;
    const livingName = s.livingSource === 'manual' ? '生活費の予想（自分で決めた額）' : `生活費の予想（使った ${yen(s.livingSpent)} + 残り${s.daysToEstimate}日 × 1日 ${yen(s.daily ?? 0)}）`;
    const list = [];
    if (s.income !== null) list.push([s.incomeSource === 'estimate' ? '収入（過去の期間のうち一番少ない額）' : '収入（この期間に入った額）', s.income]);
    list.push(['固定費（払った分）', -s.fixedPaid], ['固定費（これから払う見込み）', -s.fixedUpcoming]);
    if (s.living !== null) list.push([livingName, -s.living]);
    if (s.amount !== null) list.push(['開発部に回せるお金', s.amount]);
    $('surplus-rows').replaceChildren(...list.flatMap(([name, amount], i) => {
      const dt = document.createElement('dt');
      dt.textContent = name;
      const dd = document.createElement('dd');
      dd.textContent = signed(amount);
      if (s.amount !== null && i === list.length - 1) { dt.className = 'strong'; dd.className = 'strong'; }
      return [dt, dd];
    }));
    const basis = s.daily === null
      ? `1日あたりの平均は、${md(s.sampleFrom)} からの支出の記録が7日分たまると出せます（いまは${s.sampleDays}日分）。`
      : `1日あたりの平均 ${yen(s.daily)} は、${md(s.sampleFrom)}〜${md(s.sampleTo)} の${s.sampleDays}日間に使った生活費（固定費以外の支出）から出しています。それより前の支出は使っていません。`;
    $('surplus-help').textContent = `${basis}年末のように出費が多い時期だけの記録だと、予想は高めに出ます。合わないときは、下で自分で決められます。`;
    if (document.activeElement !== $('living-input')) $('living-input').value = state.data.livingEstimate ?? '';
    if (document.activeElement !== $('surplus-start-input')) $('surplus-start-input').value = s.startMonth;
  }

  function renderSummary() {
    const { summary, monthlyBudget } = state.data;
    $('sum-income').textContent = yen(summary.income);
    $('sum-expense').textContent = yen(summary.expense);
    const bal = $('sum-balance');
    bal.textContent = `${summary.balance < 0 ? '−' : ''}${yen(summary.balance)}`;
    bal.className = summary.balance < 0 ? 'minus' : '';
    // 合計に数えていないものは、別枠で知らせる
    const extra = [];
    if (summary.excludedIncome) extra.push(`収入に数えない入金（仕送りなど）が ${yen(summary.excludedIncome)}`);
    if (summary.excludedExpense) extra.push(`支出に数えない出金（ルールで別枠にしたもの）が ${yen(summary.excludedExpense)}`);
    if (summary.transferOut) extra.push(`自分の口座あての振替が ${yen(summary.transferOut)}`);
    const ex = $('sum-excluded');
    ex.hidden = extra.length === 0 && !summary.payslipIncome;
    ex.textContent = [
      summary.payslipIncome ? `収入のうち ${yen(summary.payslipIncome)} は、給与明細の手取りから数えています。` : '',
      extra.length ? `このほかに、${extra.join('、')} あります。` : '',
    ].join('');

    renderPlan();
    renderSurplus();
  }

  function renderBreakdown() {
    const rows = state.data.summary.expenseByCategory;
    $('breakdown-card').hidden = rows.length === 0;
    const total = state.data.summary.expense;
    $('breakdown').replaceChildren(...rows.map((r) => {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'breakdown-row';
      const name = document.createElement('span');
      name.textContent = r.category;
      const amount = document.createElement('span');
      amount.className = 'amount';
      amount.textContent = `${yen(r.amount)}（${Math.round((r.amount / total) * 100)}%）`;
      row.append(name, amount);
      const bar = document.createElement('div');
      bar.className = 'bar';
      const fill = document.createElement('span');
      fill.style.width = `${(r.amount / total) * 100}%`;
      bar.append(fill);
      li.append(row, bar);
      return li;
    }));
  }

  const dayFmt = new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short' });
  function renderEntries() {
    const { entries } = state.data;
    $('money-empty').hidden = entries.length > 0;
    const nodes = [];
    let lastDate = null;
    for (const e of entries) {
      if (e.date !== lastDate) {
        lastDate = e.date;
        const head = document.createElement('li');
        head.className = 'day-head';
        const [y, m, d] = e.date.split('-').map(Number);
        head.textContent = dayFmt.format(new Date(y, m - 1, d));
        nodes.push(head);
      }
      const li = $('entry-tpl').content.firstElementChild.cloneNode(true);
      li.querySelector('.entry-category').textContent = e.category;
      if (e.source === 'import') {
        const tag = document.createElement('span');
        tag.className = 'entry-source';
        tag.textContent = '明細';
        li.querySelector('.entry-category').append(tag);
      }
      li.querySelector('.entry-memo').textContent = e.memo ?? '';
      const amount = li.querySelector('.entry-amount');
      amount.textContent = `${e.type === 'income' ? '＋' : '−'}${yen(e.amount)}`;
      if (e.excluded) amount.classList.add('excluded');
      else if (e.type === 'income') amount.classList.add('plus');
      if (e.payslipId) {
        const tag = document.createElement('span');
        tag.className = 'entry-source';
        tag.textContent = '給与明細あり';
        li.querySelector('.entry-category').append(tag);
      }
      if (e.excluded || e.issue) {
        const tag = document.createElement('span');
        tag.className = 'entry-source';
        tag.textContent = e.issue ? '要確認' : e.transferAccountId || e.transferIn ? '振替（数えない）' : '合計に数えない';
        li.querySelector('.entry-category').append(tag);
      }
      li.querySelector('.edit').onclick = () => startEdit(e);
      const del = li.querySelector('.delete');
      // 削除は元に戻せないので、2回押して初めて実行する
      const armed = state.deleteArmed === e.id;
      del.textContent = armed ? 'もう一度押すと削除' : '削除';
      del.classList.toggle('danger', armed);
      del.onclick = async () => {
        if (state.deleteArmed !== e.id) {
          state.deleteArmed = e.id;
          return renderEntries();
        }
        state.deleteArmed = null;
        try {
          await api(`/api/money/entries/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
          if (state.editing === e.id) resetForm();
          await load();
          toast('記録を削除しました');
        } catch (err) {
          toast(err.message, true);
        }
      };
      nodes.push(li);
    }
    $('entries').replaceChildren(...nodes);
  }

  function render() {
    const [y, m] = state.month.split('-').map(Number);
    $('month-label').textContent = `${y}年${m}月`;
    renderSummary();
    renderBreakdown();
    renderEntries();
    renderRules();
    renderDocs();
  }

  // ---- 給与明細と源泉徴収票 ----
  const docs = { deleteArmed: null };
  /** 「名前: 金額」の並びを作る */
  function docRows(rows) {
    const dl = document.createElement('dl');
    dl.className = 'doc-rows';
    for (const [name, amount, strong] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = name;
      const dd = document.createElement('dd');
      dd.textContent = yen(amount);
      if (strong) { dt.className = 'strong'; dd.className = 'strong'; }
      dl.append(dt, dd);
    }
    return dl;
  }
  function docNote(text, bad) {
    const p = document.createElement('p');
    p.className = bad ? 'doc-note bad' : 'doc-note';
    p.textContent = text;
    return p;
  }
  /** 給与明細1枚分の表示。saved なら、突き合わせの結果も出す */
  const slash = (date) => date.split('-').map(Number).join('/');
  function payslipNode(p, saved) {
    const li = document.createElement('li');
    const title = document.createElement('p');
    title.className = 'doc-title';
    const name = p.kind === 'bonus' ? '賞与明細' : '給与明細';
    const forMonth = p.forMonth ? `${slash(p.forMonth)}月分` : '';
    title.textContent = `${name}　${saved ? `${slash(p.payDate)} 支給` : forMonth}${p.payer ? `　${p.payer}` : ''}`;
    const total = p.deductions.reduce((a, x) => a + x.amount, 0);
    li.append(title);
    if (!saved) {
      // 支給日は、確認画面で確かめて直せる。明細に書かれていなければ、本人が入れるまで記録できない
      const label = document.createElement('label');
      label.className = 'doc-date';
      label.textContent = '支給日（給与が振り込まれた日）';
      const input = document.createElement('input');
      input.type = 'date';
      input.className = 'payslip-date';
      input.value = p.payDate ?? '';
      input.onchange = () => { p.payDate = input.value || undefined; delete p.payDateFromRule; renderImport(); };
      label.append(input);
      li.append(label);
      if (p.payDateFromRule) {
        const hints = ['明細に支給日が書かれていなかったので、給料日の設定から求めた日を入れています。違っていたら直してください。'];
        // 発行日と月が食い違うときは、当月払い・翌月払いの設定が違うかもしれないので知らせる
        if (p.issueDate && p.issueDate.slice(0, 7) !== p.payDate.slice(0, 7)) hints.push(`明細の発行日は ${slash(p.issueDate)} で、求めた支給日と月が違います。「給料日」の設定（その月か次の月か）が合っているか、実際の入金日で確かめてください。`);
        else if (p.issueDate) hints.push(`明細の発行日は ${slash(p.issueDate)} です。`);
        if (p.depositDates?.length) hints.push(`銀行の明細には、手取りと同じ金額の入金が ${p.depositDates.map(slash).join('、')} にあります。`);
        li.append(docNote(hints.join(''), true));
      }
      if (!p.payDate) {
        const hints = ['この明細には支給日が書かれていませんでした。通帳などで確かめて入れてください。'];
        if (p.issueDate) hints.push(`発行日は ${slash(p.issueDate)} です（支給日と同じとは限りません）。`);
        if (p.depositDates?.length) hints.push(`銀行の明細には、手取りと同じ金額の入金が ${p.depositDates.map(slash).join('、')} にあります。`);
        li.append(docNote(hints.join(''), true));
      }
    }
    li.append(docRows([['総支給額', p.gross, true], ...p.deductions.map((x) => [x.name, x.amount]), ['控除の合計', total], ['手取り（差引支給額）', p.net, true]]));
    if (p.deductions.length === 0 || p.gross - total !== p.net) li.append(docNote('総支給額から控除を引いた額が、手取りと合いません。読み取りに誤りがあるかもしれないので、元の明細と見比べてください。', true));
    if (saved) li.append(p.entryId ? docNote('銀行の明細の入金と一致しました（収入はその入金で数えています）。') : p.counted ? docNote('銀行の明細に入金が見つからないので、この手取りを収入に数えています。あとで入金のある明細を読み込むと、入金の側に一本化します。') : docNote('近い日に金額の違う給与の入金があるため、収入に足していません。', true));
    return li;
  }
  function withholdingNode(w) {
    const li = document.createElement('li');
    const title = document.createElement('p');
    title.className = 'doc-title';
    title.textContent = `源泉徴収票　${w.year}年分${w.payer ? `　${w.payer}` : ''}`;
    const rows = [['支払金額', w.payment, true]];
    if (w.afterDeduction !== undefined) rows.push(['給与所得控除後の金額', w.afterDeduction]);
    if (w.socialInsurance !== undefined) rows.push(['社会保険料等の金額', w.socialInsurance]);
    rows.push(['源泉徴収税額', w.withholdingTax, true]);
    li.append(title, docRows(rows));
    return li;
  }
  /** 削除ボタン（2回押して実行） */
  function docDelete(kind, id) {
    const wrap = document.createElement('div');
    wrap.className = 'reply-actions';
    const del = document.createElement('button');
    del.type = 'button';
    const armed = docs.deleteArmed === id;
    del.className = armed ? 'ghost small danger' : 'ghost small';
    del.textContent = armed ? 'もう一度押すと削除' : '削除';
    del.onclick = async () => {
      if (docs.deleteArmed !== id) { docs.deleteArmed = id; return renderDocs(); }
      docs.deleteArmed = null;
      try {
        await api(`/api/money/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        await load();
        toast('削除しました');
      } catch (err) {
        toast(err.message, true);
      }
    };
    wrap.append(del);
    return wrap;
  }
  function renderDocs() {
    const slips = state.data.payslips ?? [];
    $('payslips-card').hidden = slips.length === 0;
    $('payslips-list').replaceChildren(...slips.map((p) => { const li = payslipNode(p, true); li.append(docDelete('payslips', p.id)); return li; }));
    const pd = state.data.payday;
    $('payday-now').textContent = pd
      ? `いまの設定: 「○月分」は${pd.month === 'next' ? '次の月' : 'その月'}の ${pd.day === 31 ? '末日' : `${pd.day}日`}（休みの日は${{ before: '前の営業日', after: '次の営業日', none: 'ずらさない' }[pd.shift]}）`
      : '給料日は決めていません。';
    if (pd && document.activeElement !== $('payday-day')) { $('payday-day').value = String(pd.day); $('payday-shift').value = pd.shift; $('payday-month').value = pd.month; }
    const holds = state.data.withholdings ?? [];
    $('withholdings-card').hidden = holds.length === 0;
    $('withholdings-count').textContent = `（${holds.length}件）`;
    $('withholdings-list').replaceChildren(...holds.map((w) => { const li = withholdingNode(w); li.append(docDelete('withholdings', w.id)); return li; }));
  }

  // ---- 収入に数えない振込元のルールと、今の記録への反映 ----
  const reapply = { armed: false, busy: false, timer: null };
  function renderRules() {
    const rules = state.data.rules ?? [];
    $('rules-count').textContent = rules.length ? `（${rules.length}件）` : '';
    $('rules-list').replaceChildren(...rules.map((r) => {
      const li = document.createElement('li');
      const text = document.createElement('span');
      text.className = 'rule-text';
      text.textContent = r.keywords.join('、');
      const cat = document.createElement('span');
      cat.className = 'rule-category';
      cat.textContent = `${r.applies === 'expense' ? '出金' : '入金'} → ${r.category}${r.exclude ? '（合計に数えない）' : ''}`;
      text.append(cat);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ghost small';
      del.textContent = '削除';
      del.onclick = async () => {
        try {
          await api(`/api/money/rules/${encodeURIComponent(r.id)}`, { method: 'DELETE' });
          await load();
          toast('ルールを削除しました。下の「今の記録を更新する」で記録にも反映できます');
        } catch (err) {
          toast(err.message, true);
        }
      };
      li.append(text, del);
      return li;
    }));
    renderAccounts();
    renderIssues();
    renderUpdate();
  }

  // ---- 自分の口座と、確認が必要な取引 ----
  const ISSUE_TEXT = {
    'unknown-destination': () => '振替ですが、振り込み先が分かりません。「自分の口座」に振り込み先を登録するか、カテゴリを直してください。いまは支出に数えています。',
    'no-destination-statement': (n) => `振り込み先「${n}」の、この時期の明細がまだ読み込まれていません。${n}の明細を、口座に「${n}」を選んで読み込んでください。`,
    'no-matching-deposit': (n) => `振り込み先「${n}」の明細に、対応する入金（同じ金額・近い日付）が見つかりません。`,
    'salary-amount-mismatch': () => '給与明細の支給日の近くに、手取りと金額の違う給与の入金があります。二重に数えないよう、この給与明細は収入に足していません。入金と給与明細のどちらかの金額・日付が違っていないか確かめ、違うほうを直すか削除してください。',
    'unknown-source': () => '振替の入金ですが、出どころの出金が見つかりません。出金側の口座の明細を読み込むか、「自分の口座」にこの口座を登録してください。いまは収入に数えていません。',
  };
  const ISSUE_TITLE = {
    'unknown-destination': '振り込み先が分からない振替',
    'no-destination-statement': '振り込み先の明細がまだ無い振替',
    'no-matching-deposit': '振り込み先の明細に入金が見つからない振替',
    'unknown-source': '出どころが分からない振替の入金',
    'salary-amount-mismatch': '入金と金額が合わない給与明細',
  };
  function issueNode(i) {
    const li = document.createElement('li');
    const head = document.createElement('div');
    head.className = 'issue-head';
    const memo = document.createElement('span');
    memo.className = 'memo';
    const [y, m, d] = i.date.split('-').map(Number);
    memo.textContent = `${y}/${m}/${d}　${i.memo ?? '（メモなし）'}`;
    const amount = document.createElement('span');
    amount.className = 'amount';
    amount.textContent = `${i.type === 'income' ? '＋' : '−'}${yen(i.amount)}`;
    head.append(memo, amount);
    li.append(head);
    return li;
  }
  function renderIssues() {
    const issues = state.data?.issues ?? [];
    const errors = errorLog.list;
    // メインの画面には件数の1行だけを出し、中身は別の画面で見る
    const parts = [];
    if (issues.length) parts.push(`確認が必要な取引 ${issues.length}件`);
    if (errors.length) parts.push(`エラーの記録 ${errors.length}件`);
    $('issues-open').hidden = parts.length === 0;
    $('issues-open').replaceChildren(parts.join('・'), Object.assign(document.createElement('span'), { textContent: '見る ›' }));
    $('issues-count').textContent = `（${issues.length}件）`;
    $('issues-none').hidden = issues.length > 0;
    // 同じ原因のものをまとめ、説明は原因ごとに1回だけ出す（相手の口座ごとに分ける）
    const groups = new Map();
    for (const i of issues) {
      const key = `${i.issue}\n${i.accountName ?? ''}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    }
    $('issues-list').replaceChildren(...[...groups.values()].flatMap((list) => {
      const first = list[0];
      const title = document.createElement('p');
      title.className = 'issue-group';
      title.textContent = `${ISSUE_TITLE[first.issue] ?? '確認が必要'}${first.accountName ? `（${first.accountName}）` : ''}　${list.length}件`;
      const why = document.createElement('p');
      why.className = 'issue-why';
      why.textContent = (ISSUE_TEXT[first.issue] ?? (() => '確認してください。'))(first.accountName ?? '');
      const ul = document.createElement('ul');
      ul.className = 'issue-list';
      ul.append(...list.slice(0, 30).map(issueNode));
      if (list.length > 30) ul.append(Object.assign(document.createElement('li'), { textContent: `ほか ${list.length - 30} 件` }));
      return [title, why, ul];
    }));
    $('errors-count').textContent = `（${errors.length}件）`;
    $('errors-none').hidden = errors.length > 0;
    $('errors-clear').hidden = errors.length === 0;
    $('errors-list').replaceChildren(...errors.map((e) => {
      const li = document.createElement('li');
      const time = document.createElement('div');
      time.className = 'issue-time';
      const t = new Date(e.at);
      time.textContent = `${t.getMonth() + 1}/${t.getDate()} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
      const text = document.createElement('div');
      text.textContent = e.text;
      li.append(time, text);
      return li;
    }));
  }
  const showIssues = (on) => {
    $('money').classList.toggle('show-issues', on);
    scrollTo(0, 0);
  };
  $('issues-open').onclick = () => showIssues(true);
  $('issues-back').onclick = () => showIssues(false);
  $('errors-clear').onclick = () => { errorLog.clear(); renderIssues(); };
  function renderAccounts() {
    const accounts = state.data.accounts ?? [];
    $('accounts-count').textContent = accounts.length ? `（${accounts.length}件）` : '';
    $('accounts-list').replaceChildren(...accounts.map((a) => {
      const li = document.createElement('li');
      const text = document.createElement('span');
      text.className = 'rule-text';
      text.textContent = a.name;
      const sub = document.createElement('span');
      sub.className = 'rule-category';
      sub.textContent = `明細での書かれ方: ${a.keywords.join('、')}`;
      text.append(sub);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ghost small';
      del.textContent = '削除';
      del.onclick = async () => {
        try {
          await api(`/api/money/accounts/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
          await load();
          toast('口座を削除しました。下の「今の記録を更新する」で記録にも反映できます');
        } catch (err) {
          toast(err.message, true);
        }
      };
      li.append(text, del);
      return li;
    }));
    // 明細の確認画面の「この明細の口座」
    const select = $('import-account');
    const current = select.value;
    select.replaceChildren(new Option('選ばない（口座が分からない・登録していない）', ''), ...accounts.map((a) => new Option(a.name, a.id)));
    if (accounts.some((a) => a.id === current)) select.value = current;
  }
  $('account-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const keywords = $('account-keywords').value.split(/[、,，\n]/).map((k) => k.trim()).filter(Boolean);
    try {
      await api('/api/money/accounts', { method: 'POST', body: JSON.stringify({ name: $('account-name').value, keywords }) });
      $('account-name').value = '';
      $('account-keywords').value = '';
      await load();
      toast('登録しました。今ある記録には、下の「今の記録を更新する」で反映できます');
    } catch (err) {
      toast(err.message, true);
    }
  };
  // 対象を切り替えたら、よくある設定に合わせる（入金: 仕送りとして数えない / 出金: カテゴリだけ付けて数える）
  $('rule-applies').onchange = () => {
    const income = $('rule-applies').value === 'income';
    $('rule-exclude').checked = income;
    $('rule-exclude-line').hidden = !income; // 出金は、ほかの支出と同じく必ず数える
    if (income && !$('rule-category').value) $('rule-category').value = '仕送り';
    if (!income && $('rule-category').value === '仕送り') $('rule-category').value = '';
  };
  function renderUpdate() {
    const btn = $('reapply-btn');
    btn.classList.toggle('danger', reapply.armed);
    btn.disabled = reapply.busy;
    if (reapply.busy) btn.textContent = '更新しています…';
    else if (!reapply.armed) btn.textContent = '今の記録を更新する';
    $('update-plan').hidden = !reapply.armed;
    $('update-ai').disabled = reapply.armed || reapply.busy;
  }
  $('rule-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const keywords = $('rule-keywords').value.split(/[、,，\n]/).map((k) => k.trim()).filter(Boolean);
    try {
      await api('/api/money/rules', { method: 'POST', body: JSON.stringify({ keywords, category: $('rule-category').value, applies: $('rule-applies').value, exclude: $('rule-exclude').checked }) });
      $('rule-keywords').value = '';
      await load();
      toast('登録しました。今ある記録には、下の「今の記録を更新する」で反映できます');
    } catch (err) {
      toast(err.message, true);
    }
  };
  // 1回目は何が起きるかを調べて見せ、2回目で実行する
  const disarm = () => { reapply.armed = false; renderUpdate(); };
  $('update-ai').onchange = disarm;
  $('reapply-btn').onclick = async () => {
    const btn = $('reapply-btn');
    const ai = $('update-ai').checked && !$('update-ai-wrap').hidden;
    clearTimeout(reapply.timer);
    // 1回目（調べるだけ）で終わったときは、表示を「もう一度押すと実行」のまま残す
    let executing = false;
    try {
      if (!reapply.armed) {
        const plan = await api('/api/money/reapply', { method: 'POST', body: JSON.stringify({ dryRun: true }) });
        const aiCount = ai ? plan.ai.targets : 0;
        if (plan.changed === 0 && aiCount === 0) {
          return toast(ai ? 'AIで付け直せる記録がなく、設定の反映で変わるものもありません' : '今の記録は、すでに設定どおりです（変わるものはありません）');
        }
        const lines = [`設定の反映で ${plan.changed} 件が変わります。`];
        if (plan.keptManual) lines.push(`自分で決めたカテゴリの ${plan.keptManual} 件は、カテゴリを変えません。`);
        if (aiCount) lines.push(`AIには ${aiCount} 件のメモと金額を送ります。料金の目安は約 ${plan.ai.estimateYen} 円です（概算）。数分かかることがあります。`);
        $('update-plan').textContent = lines.join(' ');
        reapply.armed = true;
        renderUpdate();
        btn.textContent = 'もう一度押すと実行';
        reapply.timer = setTimeout(disarm, 15000);
        return;
      }
      executing = true;
      reapply.armed = false;
      reapply.busy = true;
      renderUpdate();
      const r = await api('/api/money/reapply', { method: 'POST', body: JSON.stringify({ ai }) });
      await load();
      const parts = [`設定の反映で ${r.changed} 件を更新しました`];
      if (r.aiTargets) parts.push(`AIが ${r.aiTargets} 件を見直し、${r.aiChanged} 件のカテゴリを変えました`);
      toast(parts.join('。'));
    } catch (err) {
      toast(err.message, true);
      load().catch(() => {});
      executing = true;
    } finally {
      if (executing) {
        reapply.armed = false;
        reapply.busy = false;
        renderUpdate();
      }
    }
  };

  async function load() {
    state.data = await api(`/api/money?month=${state.month}&today=${today()}`);
    render();
  }

  async function changeMonth(by) {
    state.month = shiftMonth(state.month, by);
    state.deleteArmed = null;
    await load();
    if (!state.editing) resetForm();
  }

  $('month-prev').onclick = () => changeMonth(-1).catch((err) => toast(err.message, true));
  $('month-next').onclick = () => changeMonth(1).catch((err) => toast(err.message, true));
  document.querySelectorAll('#entry-form .segment button').forEach((b) => (b.onclick = () => setType(b.dataset.type)));
  $('entry-category').onchange = () => {
    const isNew = $('entry-category').value === NEW_CATEGORY;
    $('entry-category-new-wrap').hidden = !isNew;
    if (isNew) $('entry-category-new').focus();
  };
  $('entry-cancel').onclick = resetForm;

  $('entry-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const amount = parseYen($('entry-amount').value);
    if (amount === null) {
      toast('金額は1円以上の数字で入力してください', true);
      return $('entry-amount').focus();
    }
    const picked = $('entry-category').value;
    const category = picked === NEW_CATEGORY ? $('entry-category-new').value.trim() : picked;
    if (!category) {
      toast('新しいカテゴリの名前を入力してください', true);
      return $('entry-category-new').focus();
    }
    const body = { type: state.type, amount, category, date: $('entry-date').value, memo: $('entry-memo').value };
    const btn = $('entry-submit');
    btn.disabled = true;
    try {
      const editing = state.editing;
      await api(editing ? `/api/money/entries/${encodeURIComponent(editing)}` : '/api/money/entries', {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      });
      // 記録した日付の月を表示する（別の月の日付で記録しても、どこに入ったか分かるように）
      state.month = body.date.slice(0, 7);
      await load();
      resetForm();
      toast(editing ? '記録を直しました' : `${category} ${yen(amount)} を記録しました`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };

  async function saveLiving(amount) {
    try {
      await api('/api/money/living-estimate', { method: 'PUT', body: JSON.stringify({ amount }) });
      await load();
      toast(amount === null ? '生活費の予想を自動の計算に戻しました' : `生活費の予想を ${yen(amount)} にしました`);
    } catch (err) {
      toast(err.message, true);
    }
  }
  $('living-form').onsubmit = (ev) => {
    ev.preventDefault();
    const amount = Number($('living-input').value.normalize('NFKC').replace(/[,，円¥\s]/g, ''));
    if (!Number.isInteger(amount) || amount < 0 || $('living-input').value.trim() === '') return toast('金額を数字で入力してください', true);
    saveLiving(amount);
  };
  $('living-clear').onclick = () => saveLiving(null);

  $('surplus-start-form').onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      await api('/api/money/surplus-start', { method: 'PUT', body: JSON.stringify({ month: $('surplus-start-input').value }) });
      await load();
      toast('平均を出し始める月を変えました');
    } catch (err) {
      toast(err.message, true);
    }
  };

  $('budget-edit').onclick = () => {
    const form = $('budget-form');
    form.hidden = !form.hidden;
    if (!form.hidden) {
      $('budget-input').value = state.data?.monthlyBudget ?? state.data?.plan?.budget ?? '';
      $('budget-input').focus();
    }
  };
  async function saveBudget(amount) {
    try {
      await api('/api/money/budget', { method: 'PUT', body: JSON.stringify({ amount }) });
      $('budget-form').hidden = true;
      await load();
      toast(amount === null ? '予算を自動の計算に戻しました' : `予算を ${yen(amount)} にしました`);
    } catch (err) {
      toast(err.message, true);
    }
  }
  const savePayday = async (payday) => {
    try {
      await api('/api/money/payday', { method: 'PUT', body: JSON.stringify({ payday }) });
      await load();
      toast(payday ? '給料日を決めました' : '給料日の設定をなくしました');
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('payday-form').onsubmit = (ev) => {
    ev.preventDefault();
    const day = Number($('payday-day').value);
    if (!Number.isInteger(day) || day < 1 || day > 31) return toast('給料日は1〜31の数字で入力してください', true);
    savePayday({ day, shift: $('payday-shift').value, month: $('payday-month').value });
  };
  $('payday-clear').onclick = () => savePayday(null);
  $('budget-form').onsubmit = (ev) => {
    ev.preventDefault();
    const amount = parseYen($('budget-input').value);
    if (amount === null) {
      toast('予算は1円以上の数字で入力してください', true);
      return $('budget-input').focus();
    }
    return saveBudget(amount);
  };
  $('budget-clear').onclick = () => saveBudget(null);
  // 使ったその場で記録できるよう、手入力の欄を開いて金額にカーソルを置く
  $('plan-record').onclick = () => {
    $('manual').open = true;
    if (state.editing === null) { setType('expense'); $('entry-date').value = today(); }
    $('manual').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('entry-amount').focus({ preventScroll: true });
  };

  // ---- 明細の読み込み：ファイルを選ぶ → AIが候補を作る → 確かめて記録 ----
  const imp = { candidates: [], payslips: [], withholdings: [], busy: false };
  const readAsBase64 = (file) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(new Error('ファイルを読めませんでした'));
    r.readAsDataURL(file);
  });

  function renderImport() {
    const docCount = imp.payslips.length + imp.withholdings.length;
    const reviewing = imp.candidates.length > 0 || docCount > 0;
    $('import-privacy').hidden = reviewing;
    $('import-pick').hidden = !state.canImport || imp.busy || reviewing;
    $('import-help').hidden = reviewing;
    $('import-off').hidden = state.canImport;
    $('import-busy').hidden = !imp.busy;
    $('import-review').hidden = !reviewing;
    if (!reviewing) return;
    const picked = imp.candidates.filter((c) => c.checked);
    $('import-save').textContent = `選んだ ${picked.length + docCount} 件を記録する`;
    const needDate = imp.payslips.some((p) => !p.payDate);
    $('import-save').disabled = picked.length + docCount === 0 || imp.busy || needDate;
    if (needDate) $('import-save').textContent = '支給日を入れると記録できます';
    $('import-entries-wrap').hidden = imp.candidates.length === 0;
    $('import-docs').replaceChildren(...imp.payslips.map((p) => payslipNode(p, false)), ...imp.withholdings.map(withholdingNode));
    $('import-list').replaceChildren(...imp.candidates.map((c) => {
      const li = $('candidate-tpl').content.firstElementChild.cloneNode(true);
      li.classList.toggle('off', !c.checked);
      const check = li.querySelector('.candidate-check');
      check.checked = c.checked;
      check.onchange = () => { c.checked = check.checked; renderImport(); };
      li.querySelector('.candidate-memo').textContent = c.memo || c.category;
      const date = li.querySelector('.candidate-date');
      const [y, m, d] = c.date.split('-').map(Number);
      date.textContent = `${y}/${m}/${d}`;
      if (c.transfer) date.append('　自分の口座あての振替（支出に数えない）');
      else if (c.excluded) date.append('　合計に数えない');
      if (c.duplicate) {
        const dup = document.createElement('span');
        dup.className = 'dup';
        dup.textContent = '　同じ金額の記録がすでにあります（同じ日か、手入力の前後1日）。別の支出なら、チェックを入れてください';
        date.append(dup);
      }
      const amount = li.querySelector('.entry-amount');
      amount.textContent = `${c.type === 'income' ? '＋' : '−'}${yen(c.amount)}`;
      if (c.type === 'income') amount.classList.add('plus');
      const select = li.querySelector('.candidate-category');
      const names = [...new Set([...(state.data?.categories[c.type] ?? []), c.category])];
      select.replaceChildren(...names.map((n) => new Option(n, n)));
      select.value = c.category;
      select.onchange = () => { c.category = select.value; c.categoryEdited = true; };
      return li;
    }));
  }

  $('import-file').onchange = async () => {
    const file = $('import-file').files[0];
    $('import-file').value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) return toast('ファイルが大きすぎます（10MBまで）', true);
    imp.busy = true;
    $('import-busy-text').textContent = `「${file.name}」をAIが読み取っています。1分ほどかかることがあります。`;
    renderImport();
    try {
      const r = await api('/api/money/import/analyze', {
        method: 'POST',
        body: JSON.stringify({ name: file.name, mime: file.type, data: await readAsBase64(file), today: today() }),
      });
      // すでに同じ記録がありそうなものは、最初から外しておく（二重に記録しないため）
      imp.candidates = r.candidates.map((c) => ({ ...c, checked: !c.duplicate }));
      imp.payslips = r.payslips ?? [];
      imp.withholdings = r.withholdings ?? [];
      const parts = [r.note];
      if (r.dropped) parts.push(`読み取れなかった行が ${r.dropped} 件あります。`);
      $('import-note').textContent = parts.filter(Boolean).join(' ');
      if (imp.candidates.length + imp.payslips.length + imp.withholdings.length === 0) toast(r.note || 'お金の出入りを読み取れませんでした', true);
    } catch (err) {
      toast(err.message, true);
    } finally {
      imp.busy = false;
      renderImport();
    }
  };
  $('import-cancel').onclick = () => { imp.candidates = []; imp.payslips = []; imp.withholdings = []; renderImport(); };
  $('import-save').onclick = async () => {
    const picked = imp.candidates.filter((c) => c.checked);
    imp.busy = true;
    renderImport();
    $('import-busy').hidden = true;
    try {
      const entries = picked.map(({ type, amount, category, date, memo, categoryEdited }) => ({ type, amount, category, date, memo, categoryEdited: categoryEdited === true }));
      const said = [];
      // 給与明細・源泉徴収票を先に記録する（失敗したら、取引の記録にも進まない）
      if (imp.payslips.length + imp.withholdings.length > 0) {
        const r = await api('/api/money/documents', { method: 'POST', body: JSON.stringify({ payslips: imp.payslips, withholdings: imp.withholdings }) });
        if (r.payslips) said.push(`給与明細 ${r.payslips} 件`);
        if (r.withholdings) said.push(`源泉徴収票 ${r.withholdings} 件`);
        if (r.skipped) said.push(`記録済みの ${r.skipped} 件は飛ばしました`);
      }
      const months = [...picked.map((c) => c.date.slice(0, 7)), ...imp.payslips.map((p) => p.payDate.slice(0, 7))];
      imp.payslips = [];
      imp.withholdings = [];
      if (entries.length > 0) {
        const { count, adopted } = await api('/api/money/entries/bulk', { method: 'POST', body: JSON.stringify({ entries, accountId: $('import-account').value || undefined }) });
        said.push(`取引 ${count} 件${adopted ? `（記録済みの ${adopted} 件には、口座だけを付けました）` : ''}`);
      }
      imp.candidates = [];
      // 取り込んだ中で一番新しい月を表示する
      if (months.length > 0) state.month = months.sort().at(-1);
      await load();
      toast(`記録しました: ${said.join('、')}`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      imp.busy = false;
      renderImport();
    }
  };

  return {
    /** タブを開いたとき：最新を読み込む。入力途中の内容は消さない */
    async show(canImport) {
      state.canImport = Boolean(canImport);
      $('update-ai-wrap').hidden = !state.canImport;
      const first = state.data === null;
      await load();
      if (first) resetForm();
      // カテゴリの一覧を読み込んでから、明細を選べるようにする
      renderImport();
    },
  };
}
