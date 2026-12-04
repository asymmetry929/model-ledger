(function () {
  'use strict';

  var CONFIG = {
    endpoint: 'https://model-ledger-44895.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_eXm5XcBRPvH5ql4kdyXlA0_IHjud1p9a1vaylegc4TpcVN9z3dSQJZ6'
  };

  function $(sel) { return document.querySelector(sel); }

  if (!window.WorkBuddyCloud || typeof WorkBuddyCloud.createWorkBuddyCloud !== 'function') {
    document.getElementById('loginError').hidden = false;
    document.getElementById('loginError').textContent = '组件加载失败，请检查网络后刷新页面';
    return;
  }

  var cloud = WorkBuddyCloud.createWorkBuddyCloud({
    endpoint: CONFIG.endpoint,
    oauthRelayBaseUrl: CONFIG.oauthRelayBaseUrl,
    publishableKey: CONFIG.publishableKey
  });

  var session = null;
  var items = [];
  var pendingOtp = null;
  var editingId = null;
  var activeDetailId = null;
  var statusFilter = 'all';
  var selectedBrand = '全部';
  var selectedMonth = null;
  var toastTimer = null;
  var resendTimer = null;

  // ---------- 小工具 ----------
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtMoney(n) {
    var v = Number(n || 0);
    return '¥' + v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtDate(v) {
    return v ? String(v).slice(0, 10) : '—';
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 2400);
  }

  function friendly(error) {
    if (!error) return '操作失败';
    if (error.code === '42501') return '没有访问权限';
    if (error.code === '42P01') return '数据表不存在';
    if (error.code === '23505') return '这条记录已经存在';
    return error.message || '操作失败，请重试';
  }

  function emptyHtml(title, sub) {
    return '<div class="empty"><div class="empty-icon">◇</div>' + escapeHtml(title) + '<br />' + escapeHtml(sub) + '</div>';
  }

  // ---------- 流水账计算 ----------
  function eventList(value) {
    return Array.isArray(value) ? value : [];
  }

  function purchaseList(item) {
    var list = eventList(item.purchases);
    if (!list.length) {
      list = [{ date: fmtDate(item.purchase_date), price: Number(item.price || 0), qty: Math.max(1, Number(item.quantity) || 1) }];
    }
    return list;
  }

  function saleList(item) {
    var list = eventList(item.sales);
    if (!list.length && item.status === 'sold') {
      list = [{ date: fmtDate(item.sold_date), price: Number(item.sold_price || 0), qty: Math.max(1, Number(item.quantity) || 1) }];
    }
    return list;
  }

  function sumQty(list) {
    return list.reduce(function (s, e) { return s + (Number(e.qty) || 0); }, 0);
  }

  function sumPrice(list) {
    return list.reduce(function (s, e) { return s + (Number(e.price) || 0); }, 0);
  }

  // 成本按「高单价优先消耗」计算：同款多次买入单价不同时，
  // 卖出的第 1 件按最高单价计成本，第 2 件按次高单价，以此类推。
  function soldCostBreakdown(buys, soldQty) {
    var units = [];
    buys.forEach(function (e) {
      var qty = Math.max(0, Math.floor(Number(e.qty) || 0));
      var unit = qty ? (Number(e.price) || 0) / qty : 0;
      for (var i = 0; i < qty; i++) units.push(unit);
    });
    units.sort(function (a, b) { return b - a; });
    var used = units.slice(0, Math.max(0, Math.floor(soldQty)));
    var cost = used.reduce(function (s, u) { return s + u; }, 0);
    return { cost: cost, units: used };
  }

  function itemStats(item) {
    var buys = purchaseList(item);
    var sells = saleList(item);
    var boughtQty = sumQty(buys);
    var soldQty = sumQty(sells);
    var spent = sumPrice(buys);
    var recovered = sumPrice(sells);
    var maxUnit = 0;
    buys.forEach(function (e) {
      var unit = (Number(e.price) || 0) / (Number(e.qty) || 1);
      if (unit > maxUnit) maxUnit = unit;
    });
    var breakdown = soldCostBreakdown(buys, soldQty);
    return {
      buys: buys,
      sells: sells,
      boughtQty: boughtQty,
      soldQty: soldQty,
      holdingQty: Math.max(0, boughtQty - soldQty),
      spent: spent,
      recovered: recovered,
      maxUnit: maxUnit,
      costBasis: breakdown.cost,
      costUnits: breakdown.units,
      profit: recovered - breakdown.cost
    };
  }

  function itemStatus(item) {
    var s = itemStats(item);
    if (s.soldQty > 0 && s.holdingQty > 0) return 'partial';
    if (s.soldQty > 0 && s.holdingQty <= 0) return 'sold';
    return 'holding';
  }

  function latestDate(list) {
    return list.reduce(function (best, e) {
      var d = String(e.date || '');
      return d > best ? d : best;
    }, '');
  }

  function timelineHtml(events, label) {
    if (!events.length) return '<div class="timeline-empty">暂无记录</div>';
    var sorted = events.slice().sort(function (a, b) {
      return String(a.date || '').localeCompare(String(b.date || ''));
    });
    var running = 0;
    var rows = sorted.map(function (e) {
      running += Number(e.price || 0);
      return '<div class="timeline-row">' +
        '<span>' + escapeHtml(fmtDate(e.date)) + '</span>' +
        '<span class="num">' + fmtMoney(e.price) + '</span>' +
        '<span class="num">' + (Number(e.qty) || 1) + ' 件</span>' +
        '<span class="num acc">累计 ' + fmtMoney(running) + '</span>' +
        '</div>';
    }).join('');
    return '<div class="timeline"><div class="timeline-row head"><span>日期</span><span class="num">' + label + '</span><span class="num">数量</span><span class="num">小计</span></div>' + rows + '</div>';
  }

  function highlight(text, q) {
    var s = String(text == null ? '' : text);
    if (!q) return escapeHtml(s);
    var i = s.toLowerCase().indexOf(q);
    if (i < 0) return escapeHtml(s);
    return escapeHtml(s.slice(0, i)) + '<span class="hl">' + escapeHtml(s.slice(i, i + q.length)) + '</span>' + escapeHtml(s.slice(i + q.length));
  }

  // ---------- 登录 ----------
  function showLoginError(msg) {
    var el = $('#loginError');
    el.textContent = msg;
    el.hidden = false;
  }

  async function sendCode() {
    var phone = $('#loginPhone').value.trim();
    if (!/^1\d{10}$/.test(phone)) {
      $('#phoneError').hidden = false;
      return;
    }
    $('#phoneError').hidden = true;
    $('#loginError').hidden = true;
    var btn = $('#sendCodeBtn');
    btn.disabled = true;
    btn.textContent = '发送中…';
    var result = await cloud.auth.sendOtp({ phone: phone });
    btn.disabled = false;
    if (result.error) {
      btn.textContent = '获取验证码';
      showLoginError(friendly(result.error));
      return;
    }
    pendingOtp = {
      phone: phone,
      verificationId: result.data.verificationId,
      isExistingUser: result.data.isExistingUser
    };
    toast('验证码已发送');
    var seconds = 60;
    btn.textContent = seconds + 's 后重发';
    if (resendTimer) clearInterval(resendTimer);
    resendTimer = setInterval(function () {
      seconds -= 1;
      if (seconds <= 0) {
        clearInterval(resendTimer);
        btn.textContent = '重新获取';
      } else {
        btn.textContent = seconds + 's 后重发';
      }
    }, 1000);
  }

  async function doLogin() {
    var code = $('#loginCode').value.trim();
    if (!pendingOtp) {
      showLoginError('请先获取验证码');
      return;
    }
    if (!code) {
      showLoginError('请输入验证码');
      return;
    }
    var pwd = $('#signupPwd').value;
    var pwd2 = $('#signupPwd2').value;
    var isNew = !pendingOtp.isExistingUser;
    if (isNew) {
      if (pwd.length < 6) { showLoginError('请设置至少 6 位密码'); return; }
      if (pwd !== pwd2) { showLoginError('两次输入的密码不一致'); return; }
    }
    var btn = $('#loginBtn');
    btn.disabled = true;
    btn.textContent = '登录中…';
    $('#loginError').hidden = true;
    var result = await cloud.auth.verifyOtp({
      phone: pendingOtp.phone,
      verificationId: pendingOtp.verificationId,
      isExistingUser: pendingOtp.isExistingUser,
      token: code,
      password: isNew ? pwd : undefined
    });
    btn.disabled = false;
    btn.textContent = '登录 / 注册';
    if (result.error) {
      showLoginError(friendly(result.error));
      return;
    }
    pendingOtp = null;
    if (!isNew && pwd) {
      try {
        var setRes = await cloud.auth.resetPasswordForOld({ oldPassword: '', newPassword: pwd });
        if (setRes && !setRes.error) toast('密码已设置，下次可用密码登录');
      } catch (err) {}
    }
    await enterApp(result.data);
  }

  async function doPasswordLogin() {
    var phone = ($('#pwdPhone').value || '').replace(/\D/g, '');
    var pwd = $('#pwdPassword').value;
    var err = $('#pwdError');
    if (!/^1\d{10}$/.test(phone)) {
      err.textContent = '请输入正确的 11 位手机号';
      err.hidden = false;
      return;
    }
    if (!pwd) {
      err.textContent = '请输入密码';
      err.hidden = false;
      return;
    }
    err.hidden = true;
    var btn = $('#pwdLoginBtn');
    btn.disabled = true;
    btn.textContent = '登录中…';
    var result = await cloud.auth.signInWithPassword({ phone: phone, password: pwd });
    btn.disabled = false;
    btn.textContent = '登录';
    if (result.error) {
      err.textContent = '手机号或密码不正确';
      err.hidden = false;
      return;
    }
    await enterApp(result.data);
  }

  function setLoginMode(mode) {
    $('#paneOtp').hidden = mode !== 'otp';
    $('#panePwd').hidden = mode !== 'pwd';
    $('#tabOtp').classList.toggle('active', mode === 'otp');
    $('#tabPwd').classList.toggle('active', mode === 'pwd');
    $('#loginError').hidden = true;
    $('#pwdError').hidden = true;
  }

  async function enterApp(nextSession) {
    var current = nextSession;
    try {
      var check = await cloud.auth.getSession();
      if (!check.error && check.data) current = check.data;
    } catch (e) {
      // 沿用登录方法返回的会话
    }
    session = current || {};
    $('#loginView').hidden = true;
    $('#mainView').hidden = false;
    var name = (session.user && session.user.name) || '';
    $('#userName').textContent = name || '模玩玩家';
    $('#avatar').textContent = name ? name.slice(0, 1).toUpperCase() : '玩';
    $('#fDate').value = todayStr();
    await loadItems();
  }

  // ---------- 数据 ----------
  async function loadItems() {
    $('#warehouseList').innerHTML = '<div class="empty">读取中…</div>';
    var result = await cloud.database
      .from('collection_items')
      .select('*')
      .order('purchase_date', { ascending: false })
      .order('created_at', { ascending: false });
    if (result.error) {
      toast(friendly(result.error));
      $('#warehouseList').innerHTML = emptyHtml('读取失败', '请刷新页面重试，或检查登录状态');
      return;
    }
    items = result.data || [];
    renderAll();
  }

  function readForm() {
    var priceRaw = $('#fPrice').value;
    return {
      brand: $('#fBrand').value.trim() || '未标注品牌',
      name: $('#fName').value.trim(),
      product_code: $('#fCode').value.trim() || null,
      price: Number(Number(priceRaw).toFixed(2)),
      purchase_date: $('#fDate').value
    };
  }

  function resetForm() {
    $('#addForm').reset();
    $('#fDate').value = todayStr();
    editingId = null;
    $('#editBanner').hidden = true;
    $('#saveBtn').textContent = '保存记录';
  }

  async function saveItem(event) {
    event.preventDefault();
    var payload = readForm();
    if (!payload.name) { toast('请填写产品名称'); return; }
    if (!isFinite(payload.price) || payload.price < 0) { toast('请填写正确的入手价格'); return; }
    if (!payload.purchase_date) { toast('请选择购买日期'); return; }

    var btn = $('#saveBtn');
    btn.disabled = true;
    btn.textContent = '保存中…';
    var newEvent = { date: payload.purchase_date, price: payload.price, qty: 1 };
    var result;
    var merged = false;
    var mergedQty = 1;

    if (editingId) {
      var current = items.find(function (i) { return i.id === editingId; });
      var buys = purchaseList(current || {});
      if (buys.length) {
        buys[0] = Object.assign({}, buys[0], { date: payload.purchase_date, price: payload.price });
      } else {
        buys = [newEvent];
      }
      result = await cloud.database.from('collection_items').update({
        brand: payload.brand,
        name: payload.name,
        product_code: payload.product_code,
        purchases: buys,
        price: payload.price,
        purchase_date: payload.purchase_date
      }).eq('id', editingId).select();
    } else {
      var query = cloud.database.from('collection_items').select('*');
      if (payload.product_code) {
        query = query.eq('product_code', payload.product_code);
      } else {
        query = query.eq('name', payload.name).eq('brand', payload.brand);
      }
      var found = await query;
      var existing = (!found.error && Array.isArray(found.data) && found.data.length) ? found.data[0] : null;
      if (existing) {
        var mergedBuys = purchaseList(existing).concat([newEvent]);
        mergedQty = sumQty(mergedBuys);
        merged = true;
        result = await cloud.database.from('collection_items').update({
          brand: payload.brand,
          name: payload.name,
          purchases: mergedBuys,
          quantity: mergedQty,
          price: payload.price,
          purchase_date: payload.purchase_date > String(existing.purchase_date)
            ? payload.purchase_date : existing.purchase_date
        }).eq('id', existing.id).select();
      } else {
        var insertRow = Object.assign({}, payload, {
          owner_name: (session.user && session.user.name) || null,
          purchases: [newEvent],
          sales: [],
          quantity: 1,
          status: 'holding'
        });
        result = await cloud.database.from('collection_items').insert(insertRow).select();
      }
    }
    btn.disabled = false;
    btn.textContent = editingId ? '保存修改' : '保存记录';
    if (result.error) { toast(friendly(result.error)); return; }
    if (!Array.isArray(result.data) || result.data.length === 0) {
      toast('保存失败，请确认这条记录属于你');
      return;
    }
    toast(editingId ? '已更新' : (merged ? '已合并到同款 · 现有 ' + mergedQty + ' 件' : '已归档'));
    resetForm();
    await loadItems();
    switchTab('warehouse');
  }

  async function deleteItem(id) {
    if (!window.confirm('确定删除这条记录？删除后无法恢复。')) return;
    var target = items.find(function (i) { return String(i.id) === String(id); });
    var result = await cloud.database.from('collection_items').delete().eq('id', id).select();
    if (result.error) { toast(friendly(result.error)); return; }
    if (!Array.isArray(result.data) || result.data.length === 0) { toast('删除失败，记录可能不属于你'); return; }
    if (target && Array.isArray(target.images) && target.images.length) {
      try { await cloud.storage.remove(target.images); } catch (err) {}
    }
    closeDetail();
    toast('已删除');
    await loadItems();
  }

  async function appendEvent(kind) {
    var item = items.find(function (i) { return i.id === activeDetailId; });
    if (!item) return;
    var dateInput = kind === 'buy' ? $('#addBuyDate') : $('#saleDate');
    var priceInput = kind === 'buy' ? $('#addBuyPrice') : $('#salePrice');
    var qtyInput = kind === 'buy' ? $('#addBuyQty') : $('#saleQty');
    var date = dateInput.value || todayStr();
    var priceRaw = priceInput.value;
    var price = Number(Number(priceRaw).toFixed(2));
    var qty = Math.max(1, parseInt(qtyInput.value, 10) || 1);
    if (priceRaw === '' || !isFinite(price) || price < 0) {
      toast(kind === 'buy' ? '请填写本次花费' : '请填写本次回收');
      return;
    }

    var buys = purchaseList(item);
    var sells = saleList(item);
    var patch;
    if (kind === 'buy') {
      buys = buys.concat([{ date: date, price: price, qty: qty }]);
      patch = {
        purchases: buys,
        quantity: sumQty(buys),
        price: price,
        purchase_date: date > String(item.purchase_date) ? date : item.purchase_date
      };
    } else {
      var boughtQty = sumQty(buys);
      var soldQty = sumQty(sells);
      if (soldQty + qty > boughtQty) {
        toast('转卖数量超过持有数量（当前持有 ' + Math.max(0, boughtQty - soldQty) + ' 件）');
        return;
      }
      sells = sells.concat([{ date: date, price: price, qty: qty }]);
      patch = {
        sales: sells,
        status: soldQty + qty >= boughtQty ? 'sold' : 'partial'
      };
    }
    var result = await cloud.database.from('collection_items').update(patch).eq('id', item.id).select();
    if (result.error) { toast(friendly(result.error)); return; }
    if (!Array.isArray(result.data) || result.data.length === 0) { toast('更新失败，记录可能不属于你'); return; }
    toast(kind === 'buy' ? '已追加一笔入手' : '已记录一笔转卖');
    await loadItems();
    var updated = items.find(function (i) { return i.id === item.id; });
    if (updated) openDetail(updated);
  }

  async function undoSale() {
    var item = items.find(function (i) { return i.id === activeDetailId; });
    if (!item) return;
    var sells = saleList(item);
    if (!sells.length) { toast('没有可撤销的转卖'); return; }
    sells.pop();
    var boughtQty = sumQty(purchaseList(item));
    var remaining = sumQty(sells);
    var result = await cloud.database.from('collection_items').update({
      sales: sells,
      status: remaining >= boughtQty && remaining > 0 ? 'sold' : (remaining > 0 ? 'partial' : 'holding'),
      sold_price: remaining ? sumPrice(sells) : null,
      sold_date: remaining ? latestDate(sells) : null
    }).eq('id', item.id).select();
    if (result.error) { toast(friendly(result.error)); return; }
    if (!Array.isArray(result.data) || result.data.length === 0) { toast('更新失败，记录可能不属于你'); return; }
    toast('已撤销最近一笔转卖');
    await loadItems();
    var updated = items.find(function (i) { return i.id === item.id; });
    if (updated) openDetail(updated);
  }

  // ---------- 渲染 ----------
  function itemCardHtml(item) {
    var s = itemStats(item);
    var st = itemStatus(item);
    var codeText = item.product_code
      ? '编号 ' + escapeHtml(item.product_code)
      : (item.series ? escapeHtml(item.series) : '未填编号');
    var profitTag = '';
    if (s.soldQty > 0) {
      var cls = s.profit >= 0 ? 'profit' : 'loss';
      profitTag = '<span class="tag ' + cls + '">' + (s.profit >= 0 ? '赚' : '亏') + ' ' + fmtMoney(Math.abs(s.profit)) + '</span>';
    }
    var statusText = st === 'sold' ? '已转卖' : (st === 'partial' ? '部分转卖' : '持有中');
    return '<button class="item-card" data-id="' + item.id + '" type="button">' +
      '<div class="item-top"><div>' +
      '<div class="item-name">' + escapeHtml(item.name) + '<span class="qty-badge">×' + s.boughtQty + '</span></div>' +
      '<div class="item-code">' + codeText + '</div></div>' +
      '<div class="item-price">' + fmtMoney(s.spent) + '</div></div>' +
      '<div class="item-meta">' +
      '<span class="tag">持有 ' + s.holdingQty + ' 件</span>' +
      '<span class="tag">' + fmtDate(item.purchase_date) + '</span>' +
      '<span class="tag ' + (st === 'sold' ? 'sold' : 'holding') + '">' + statusText + '</span>' +
      profitTag +
      '</div></button>';
  }

  function renderWarehouse() {
    var q = ($('#searchInput') ? $('#searchInput').value.trim().toLowerCase() : '');
    var matches = function (i) {
      return !q || [i.product_code, i.name, i.brand, i.series, i.channel, i.notes]
        .some(function (v) { return String(v || '').toLowerCase().indexOf(q) >= 0; });
    };
    var pool = items.filter(matches);
    $('#searchHint').hidden = !q;
    $('#clearSearchBtn').hidden = !q;
    if (q) $('#searchHint').textContent = '找到 ' + pool.length + ' 款匹配记录';

    var brandCount = {};
    pool.forEach(function (i) {
      var brand = i.brand || '未标注品牌';
      brandCount[brand] = (brandCount[brand] || 0) + 1;
    });
    var brands = Object.keys(brandCount).sort(function (a, b) {
      return brandCount[b] - brandCount[a] || a.localeCompare(b, 'zh-CN');
    });
    if (selectedBrand !== '全部' && brands.indexOf(selectedBrand) < 0) selectedBrand = '全部';

    $('#brandSidebar').innerHTML =
      '<button class="brand-chip' + (selectedBrand === '全部' ? ' active' : '') + '" data-brand="全部" type="button">' +
      '全部<span class="count">' + pool.length + '</span></button>' +
      brands.map(function (b) {
        return '<button class="brand-chip' + (selectedBrand === b ? ' active' : '') + '" data-brand="' + escapeHtml(b) + '" type="button">' +
          escapeHtml(b) + '<span class="count">' + brandCount[b] + '</span></button>';
      }).join('');

    var list = pool.filter(function (i) {
      var brand = i.brand || '未标注品牌';
      var st = itemStatus(i);
      var statusOk = statusFilter === 'all' ||
        (statusFilter === 'holding' && (st === 'holding' || st === 'partial')) ||
        (statusFilter === 'sold' && (st === 'sold' || st === 'partial'));
      return (selectedBrand === '全部' || brand === selectedBrand) && statusOk;
    });
    var total = list.reduce(function (s, i) { return s + itemStats(i).spent; }, 0);
    var held = list.reduce(function (s, i) { return s + itemStats(i).holdingQty; }, 0);
    $('#warehouseSummary').innerHTML = '共 <b>' + list.length + '</b> 款 · 持有 <b>' + held + '</b> 件 · 累计投入 <b>' + fmtMoney(total) + '</b>';

    if (!list.length) {
      $('#warehouseList').innerHTML = q
        ? emptyHtml('没找到相关记录', '换个编号或关键字试试')
        : (items.length
          ? emptyHtml('这个分类下暂无记录', '换个品牌或状态看看')
          : emptyHtml('这里还没有东西', '切到「录入」记下第一件入手吧'));
      return;
    }
    if (selectedBrand !== '全部') {
      $('#warehouseList').innerHTML = list.map(itemCardHtml).join('');
      return;
    }
    var groups = {};
    list.forEach(function (i) {
      var brand = i.brand || '未标注品牌';
      (groups[brand] = groups[brand] || []).push(i);
    });
    var keys = Object.keys(groups).sort(function (a, b) { return groups[b].length - groups[a].length; });
    $('#warehouseList').innerHTML = keys.map(function (k) {
      return '<div class="group"><div class="group-head"><h3>' + escapeHtml(k) + '</h3><span>' + groups[k].length + ' 款</span></div>' +
        groups[k].map(itemCardHtml).join('') + '</div>';
    }).join('');
  }

  function breakdownHtml(map) {
    var entries = Object.keys(map).map(function (k) { return [k, map[k]]; })
      .sort(function (a, b) { return b[1] - a[1]; });
    if (!entries.length) return '<div class="empty" style="padding:18px 0">暂无数据</div>';
    var max = entries[0][1] || 1;
    return entries.map(function (e) {
      var pct = Math.max(2, Math.round(e[1] / max * 100));
      return '<div class="breakdown-row"><div class="breakdown-label"><span>' + escapeHtml(e[0]) + '</span><span>' + fmtMoney(e[1]) + '</span></div>' +
        '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%"></div></div></div>';
    }).join('');
  }

  function renderStats() {
    var pad = function (n) { return n < 10 ? '0' + n : String(n); };
    var totalSpent = 0;
    var recovered = 0;
    var monthMap = {};
    var profit = 0;
    items.forEach(function (i) {
      var s = itemStats(i);
      totalSpent += s.spent;
      s.buys.forEach(function (e) {
        var month = String(e.date || '').slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(month)) monthMap[month] = (monthMap[month] || 0) + (Number(e.price) || 0);
      });
      recovered += s.recovered;
      profit += s.profit;
    });
    var net = totalSpent - recovered;
    $('#statCards').innerHTML =
      '<div class="stat-card"><div class="label">累计投入</div><div class="value">' + fmtMoney(totalSpent) + '</div></div>' +
      '<div class="stat-card"><div class="label">转卖回收</div><div class="value">' + fmtMoney(recovered) + '</div></div>' +
      '<div class="stat-card"><div class="label">净成本</div><div class="value">' + fmtMoney(net) + '</div></div>' +
      '<div class="stat-card"><div class="label">转卖盈亏</div><div class="value ' + (profit >= 0 ? 'gain' : 'loss') + '">' + (profit >= 0 ? '+' : '-') + fmtMoney(Math.abs(profit)) + '</div></div>';

    var now = new Date();
    var currentMonth = now.getFullYear() + '-' + pad(now.getMonth() + 1);
    // 固定从 2026-09 起逐月保留明细；2026-08 及以前合并成第一根柱，之后每月一根。
    var FIRST_DETAIL_MONTH = '2026-09';
    var detailMonths = [];
    var cursor = new Date(2026, 8, 1);
    var endMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    while (cursor <= endMonth) {
      detailMonths.push(cursor.getFullYear() + '-' + pad(cursor.getMonth() + 1));
      cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
    }
    if (!detailMonths.length) detailMonths.push(currentMonth);
    var earlyTotal = 0;
    Object.keys(monthMap).forEach(function (m) { if (m < FIRST_DETAIL_MONTH) earlyTotal += monthMap[m]; });

    if (selectedMonth !== 'early' && detailMonths.indexOf(selectedMonth) < 0) selectedMonth = currentMonth;

    var bars = [{ key: 'early', label: '8月前', value: earlyTotal }];
    detailMonths.forEach(function (m) {
      bars.push({ key: m, label: parseInt(m.slice(5), 10) + '月', value: monthMap[m] || 0 });
    });
    var barMax = Math.max.apply(null, bars.map(function (b) { return b.value; }).concat([1]));
    $('#monthChart').innerHTML = bars.map(function (b) {
      var h = Math.max(3, Math.round(b.value / barMax * 88));
      return '<button class="chart-col' + (b.key === selectedMonth ? ' active' : '') + '" data-month="' + b.key + '" type="button">' +
        '<div class="chart-bar-wrap"><div class="chart-bar" style="height:' + h + 'px"></div></div>' +
        '<div class="chart-label">' + b.label + '</div></button>';
    }).join('');

    var label = selectedMonth === 'early'
      ? '2026年8月及以前'
      : selectedMonth.slice(0, 4) + '年' + parseInt(selectedMonth.slice(5), 10) + '月';
    $('#chartMonthLabel').textContent = label;
    $('#chartMonthTotal').textContent = fmtMoney(selectedMonth === 'early' ? earlyTotal : (monthMap[selectedMonth] || 0));

    var brandMap = {};
    items.forEach(function (i) {
      var brand = i.brand || '未标注品牌';
      itemStats(i).buys.forEach(function (e) {
        var m = String(e.date || '').slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(m)) return;
        var hit = selectedMonth === 'early' ? m < FIRST_DETAIL_MONTH : m === selectedMonth;
        if (hit) brandMap[brand] = (brandMap[brand] || 0) + (Number(e.price) || 0);
      });
    });
    $('#brandBreakdownTitle').textContent = label + ' · 品牌花费排行';
    $('#brandBreakdown').innerHTML = Object.keys(brandMap).length
      ? breakdownHtml(brandMap)
      : '<div class="empty" style="padding:18px 0">该时段暂无入手记录</div>';
  }

  function renderAll() {
    var brands = [];
    items.forEach(function (i) { if (i.brand && brands.indexOf(i.brand) < 0) brands.push(i.brand); });
    brands.sort();
    $('#brandOptions').innerHTML = brands.map(function (b) {
      return '<option value="' + escapeHtml(b) + '"></option>';
    }).join('');
    $('#topbarStat').textContent = '已记录 ' + items.length + ' 款';
    renderWarehouse();
    renderStats();
  }

  // ---------- 详情抽屉 ----------
  // ---------- 详情图片 ----------
  var photoUrlCache = {};
  var cropState = null;
  var dragState = null;
  var viewPhotoIdx = -1;

  async function photoUrl(path) {
    if (!path) return '';
    var hit = photoUrlCache[path];
    if (hit && hit.url) return hit.url;
    try {
      var chk = await cloud.auth.getSession();
      if (!chk.error && chk.data) session = chk.data;
      var token = (session && session.accessToken) || '';
      if (!token) return '';
      var url = CONFIG.endpoint + '/.cloud/storage/object/runtime/' +
        path.split('/').map(encodeURIComponent).join('/');
      var res = await fetch(url, {
        headers: {
          'Authorization': 'Bearer ' + token,
          'X-Wb-Webapp-Access-Key': CONFIG.publishableKey
        }
      });
      if (!res.ok) {
        console.warn('[photo] 读取失败', res.status, path);
        return '';
      }
      var blob = await res.blob();
      var objUrl = URL.createObjectURL(blob);
      photoUrlCache[path] = { url: objUrl };
      return objUrl;
    } catch (err) {
      console.warn('[photo] 读取异常', err);
      return '';
    }
  }

  // SDK 的 storage.upload 固定会带 x-upsert 头，而网关 CORS 白名单里没有它，
  // 浏览器预检会直接拦掉。这里直接调上传接口，只带 Authorization。
  async function uploadToStorage(path, blob) {
    try {
      var chk = await cloud.auth.getSession();
      if (!chk.error && chk.data) session = chk.data;
    } catch (err) {}
    var token = (session && session.accessToken) || '';
    if (!token) return { error: { message: '登录状态已失效，请重新登录' } };
    var url = CONFIG.endpoint + '/.cloud/storage/object/runtime/' +
      path.split('/').map(encodeURIComponent).join('/');
    var body = new FormData();
    body.append('cacheControl', '3600');
    body.append('', blob);
    try {
      var res = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'X-Wb-Webapp-Access-Key': CONFIG.publishableKey
        },
        body: body
      });
      if (!res.ok) {
        var detail = '';
        try {
          var j = await res.json();
          detail = j.message || j.error || j.statusCode || '';
        } catch (e) {
          detail = '';
        }
        return { error: { message: String(detail || ('HTTP ' + res.status)) } };
      }
      return { data: { path: path } };
    } catch (err) {
      return { error: { message: '网络错误，请检查网络后重试' } };
    }
  }

  async function renderPhotos(item) {
    var paths = Array.isArray(item.images) ? item.images : [];
    var id = String(item.id);
    var urls = await Promise.all(paths.map(photoUrl));
    if (String(activeDetailId) !== id) return;
    var html = urls.map(function (u, idx) {
      return u ? '<button class="photo-thumb" data-idx="' + idx + '" type="button"><img src="' + u + '" alt="" /></button>' : '';
    }).join('');
    html += '<button id="addPhotoBtn" class="photo-add" type="button" aria-label="添加图片">+</button>';
    $('#photoStrip').innerHTML = html;
  }

  function activeItem() {
    return items.find(function (i) { return String(i.id) === String(activeDetailId); });
  }

  function openCrop(img, objectUrl) {
    var stage = $('#cropStage');
    var size = Math.floor(Math.min(window.innerWidth - 56, window.innerHeight * 0.5));
    size = Math.max(200, Math.min(360, size));
    stage.style.width = size + 'px';
    stage.style.height = size + 'px';
    // 默认完整装入方框（contain），空白处填白；放大到填满后才会裁切
    var base = Math.min(size / img.naturalWidth, size / img.naturalHeight);
    var ratio = Math.max(img.naturalWidth, img.naturalHeight) / Math.min(img.naturalWidth, img.naturalHeight);
    var zoomMax = Math.min(6, Math.max(2, Math.round(ratio * 100) / 100));
    var zoomEl = $('#cropZoom');
    zoomEl.max = zoomMax;
    zoomEl.value = '1';
    cropState = { img: img, size: size, base: base, zoom: 1, zoomMax: zoomMax, x: 0, y: 0, objectUrl: objectUrl || '' };
    $('#cropImg').src = objectUrl || img.src;
    layoutCrop(true);
    $('#cropMask').hidden = false;
  }

  function closeCrop() {
    if (cropState && cropState.objectUrl) {
      try { URL.revokeObjectURL(cropState.objectUrl); } catch (err) {}
    }
    $('#cropMask').hidden = true;
    cropState = null;
  }

  function layoutCrop(reset) {
    if (!cropState) return;
    var st = cropState;
    var scale = st.base * st.zoom;
    var w = st.img.naturalWidth * scale;
    var h = st.img.naturalHeight * scale;
    if (reset) {
      st.x = (st.size - w) / 2;
      st.y = (st.size - h) / 2;
    }
    // 图片小于画布时限制在画布内移动；大于画布时限制边缘不留空
    var minX = Math.min(0, st.size - w);
    var maxX = Math.max(0, st.size - w);
    var minY = Math.min(0, st.size - h);
    var maxY = Math.max(0, st.size - h);
    st.x = Math.min(maxX, Math.max(minX, st.x));
    st.y = Math.min(maxY, Math.max(minY, st.y));
    var el = $('#cropImg');
    el.style.width = w + 'px';
    el.style.height = h + 'px';
    el.style.transform = 'translate(' + st.x + 'px,' + st.y + 'px)';
  }

  async function uploadPhoto(blob) {
    var item = activeItem();
    if (!item) { toast('记录不存在'); return false; }
    if (!session || !session.user || !session.user.id) { toast('登录已失效'); return false; }
    var path = cloud.storage.userPath(session.user.id, 'items/' + item.id + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.jpg');
    var up = await uploadToStorage(path, blob);
    if (!up || up.error) {
      toast('上传失败：' + ((up && up.error && up.error.message) || '请重试'));
      return false;
    }
    var savedPath = (up.data && (up.data.path || up.data.key)) || path;
    var images = (Array.isArray(item.images) ? item.images : []).concat([savedPath]);
    var res = await cloud.database.from('collection_items').update({ images: images }).eq('id', item.id).select();
    if (res.error || !Array.isArray(res.data) || !res.data.length) { toast('保存失败，请重试'); return false; }
    item.images = images;
    delete photoUrlCache[savedPath];
    await renderPhotos(item);
    toast('图片已添加');
    return true;
  }

  async function confirmCrop() {
    if (!cropState) return;
    var st = cropState;
    var out = 900;
    var scale = st.base * st.zoom;
    var canvas = document.createElement('canvas');
    canvas.width = out;
    canvas.height = out;
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out, out);
    var k = out / st.size;
    try {
      ctx.drawImage(st.img, st.x * k, st.y * k, st.img.naturalWidth * scale * k, st.img.naturalHeight * scale * k);
    } catch (err) {
      toast('图片处理失败');
      return;
    }
    var blob = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', 0.85); });
    if (!blob) { toast('图片处理失败'); return; }
    var btn = $('#cropOkBtn');
    btn.disabled = true;
    btn.textContent = '上传中…';
    var ok = await uploadPhoto(blob);
    btn.disabled = false;
    btn.textContent = '确定';
    if (ok) closeCrop();
  }

  async function openPhotoView(idx) {
    var item = activeItem();
    if (!item || !Array.isArray(item.images) || !item.images[idx]) return;
    viewPhotoIdx = idx;
    var url = await photoUrl(item.images[idx]);
    if (!url) { toast('图片加载失败'); return; }
    $('#photoViewImg').src = url;
    $('#photoView').hidden = false;
  }

  async function deletePhoto() {
    var item = activeItem();
    if (!item || !Array.isArray(item.images) || viewPhotoIdx < 0) return;
    var path = item.images[viewPhotoIdx];
    if (!path) return;
    if (!window.confirm('删除这张图片？')) return;
    var images = item.images.slice();
    images.splice(viewPhotoIdx, 1);
    var res = await cloud.database.from('collection_items').update({ images: images }).eq('id', item.id).select();
    if (res.error) { toast('删除失败，请重试'); return; }
    item.images = images;
    if (photoUrlCache[path]) {
      try { URL.revokeObjectURL(photoUrlCache[path].url); } catch (err) {}
      delete photoUrlCache[path];
    }
    try { await cloud.storage.remove([path]); } catch (err) {}
    $('#photoView').hidden = true;
    viewPhotoIdx = -1;
    await renderPhotos(item);
    toast('已删除');
  }

  function cell(key, value, full) {
    return '<div class="detail-cell' + (full ? ' full' : '') + '"><div class="k">' + escapeHtml(key) + '</div><div class="v">' + escapeHtml(value || '—') + '</div></div>';
  }

  function openDetail(item) {
    activeDetailId = item.id;
    var s = itemStats(item);
    var st = itemStatus(item);
    $('#detailBrand').textContent = item.brand || '未标注品牌';
    $('#detailName').textContent = item.name;
    var statusText = st === 'sold' ? '已转卖' : (st === 'partial' ? '部分转卖' : '持有中');
    var html = '<div class="detail-grid">' +
      cell('累计入手', s.boughtQty + ' 件') +
      cell('当前持有', s.holdingQty + ' 件') +
      cell('累计投入', fmtMoney(s.spent)) +
      cell('最高收录单价', fmtMoney(s.maxUnit)) +
      cell('已售成本', fmtMoney(s.costBasis)) +
      cell('已转卖', s.soldQty + ' 件') +
      cell('转卖回收', fmtMoney(s.recovered)) +
      cell('产品编号', item.product_code) +
      cell('当前状态', statusText) +
      cell('备注', item.notes, true) +
      '</div>';
    var costDetail = s.costUnits.length
      ? '成本按高单价优先消耗：' + s.costUnits.slice(0, 6).map(function (u) { return fmtMoney(u); }).join(' + ') +
        (s.costUnits.length > 6 ? ' + …' : '') + ' = ' + fmtMoney(s.costBasis)
      : '暂无转卖记录';
    html += '<div class="detail-profit">转卖盈亏 · ' +
      '<span style="color:' + (s.profit >= 0 ? 'var(--gain)' : 'var(--loss)') + ';font-weight:700">' +
      (s.profit >= 0 ? '赚 ' : '亏 ') + fmtMoney(Math.abs(s.profit)) + '</span>' +
      '<div style="font-size:11px;color:var(--muted);margin-top:4px">' + costDetail + '</div>' +
      '</div>';
    $('#detailBody').innerHTML = html;

    $('#buyTimeline').innerHTML = timelineHtml(s.buys, '本次花费');
    $('#sellTimeline').innerHTML = timelineHtml(s.sells, '本次回收');
    $('#addBuyDate').value = todayStr();
    $('#addBuyPrice').value = '';
    $('#addBuyQty').value = 1;
    $('#saleDate').value = todayStr();
    $('#salePrice').value = '';
    $('#saleQty').value = 1;
    $('#undoSaleBtn').hidden = !s.sells.length;
    $('#detailMask').hidden = false;
    $('#photoStrip').innerHTML = '';
    renderPhotos(item);
  }

  function closeDetail() {
    $('#detailMask').hidden = true;
    $('#photoStrip').innerHTML = '';
    activeDetailId = null;
  }

  function startEdit(item) {
    editingId = item.id;
    $('#fBrand').value = item.brand || '';
    $('#fName').value = item.name || '';
    $('#fCode').value = item.product_code || '';
    $('#fPrice').value = item.price;
    $('#fDate').value = fmtDate(item.purchase_date);
    $('#editBanner').hidden = false;
    $('#saveBtn').textContent = '保存修改';
    closeDetail();
    switchTab('add');
  }

  // ---------- 导航与交互 ----------
  function switchTab(name) {
    document.querySelectorAll('.tab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.tab === name);
    });
    ['add', 'warehouse', 'stats', 'me'].forEach(function (t) {
      var el = $('#tab-' + t);
      if (el) el.hidden = (t !== name);
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function exportCsv() {
    if (!items.length) { toast('还没有可导出的记录'); return; }
    var header = ['品牌', '名称', '产品编号', '入手流水', '转卖流水', '累计入手', '当前持有', '累计投入', '最高收录单价', '已售成本', '转卖回收', '转卖盈亏'];
    var rows = items.map(function (i) {
      var s = itemStats(i);
      var fmtEvents = function (list) {
        return list.map(function (e) {
          return fmtDate(e.date) + ' ' + fmtMoney(e.price) + '×' + (Number(e.qty) || 1);
        }).join(' | ');
      };
      return [i.brand, i.name, i.product_code, fmtEvents(s.buys), fmtEvents(s.sells),
        s.boughtQty, s.holdingQty, s.spent, s.maxUnit, s.costBasis, s.recovered, s.profit];
    });
    var csv = '\uFEFF' + [header].concat(rows).map(function (row) {
      return row.map(function (v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }).join(',');
    }).join('\r\n');
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = '模玩账本_' + todayStr() + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    toast('已导出 ' + items.length + ' 款记录');
  }

  function bindEvents() {
    $('#loginPhone').addEventListener('input', function () { $('#phoneError').hidden = true; });
    $('#sendCodeBtn').addEventListener('click', sendCode);
    $('#loginBtn').addEventListener('click', doLogin);
    $('#tabOtp').addEventListener('click', function () { setLoginMode('otp'); });
    $('#tabPwd').addEventListener('click', function () { setLoginMode('pwd'); });
    $('#pwdLoginBtn').addEventListener('click', doPasswordLogin);
    $('#pwdPassword').addEventListener('input', function () { $('#pwdError').hidden = true; });

    $('#addForm').addEventListener('submit', saveItem);
    $('#cancelEditBtn').addEventListener('click', resetForm);

    document.querySelectorAll('.tab').forEach(function (b) {
      b.addEventListener('click', function () { switchTab(b.dataset.tab); });
    });

    $('#statusFilter').addEventListener('click', function (e) {
      var chip = e.target.closest('.chip');
      if (!chip) return;
      statusFilter = chip.dataset.status;
      document.querySelectorAll('#statusFilter .chip').forEach(function (c) {
        c.classList.toggle('active', c === chip);
      });
      renderWarehouse();
    });

    $('#brandSidebar').addEventListener('click', function (e) {
      var chip = e.target.closest('.brand-chip');
      if (!chip) return;
      selectedBrand = chip.dataset.brand || '全部';
      renderWarehouse();
    });

    $('#searchInput').addEventListener('input', renderWarehouse);
    $('#clearSearchBtn').addEventListener('click', function () {
      $('#searchInput').value = '';
      renderWarehouse();
    });

    $('#monthChart').addEventListener('click', function (e) {
      var col = e.target.closest('.chart-col');
      if (!col) return;
      selectedMonth = col.dataset.month;
      renderStats();
    });

    document.addEventListener('click', function (e) {
      var card = e.target.closest('.item-card');
      if (!card) return;
      var item = items.find(function (i) { return String(i.id) === card.dataset.id; });
      if (item) openDetail(item);
    });

    $('#closeDetailBtn').addEventListener('click', closeDetail);
    $('#detailMask').addEventListener('click', function (e) {
      if (e.target === $('#detailMask')) closeDetail();
    });

    // 图片：加图、裁剪、查看、删除
    $('#photoStrip').addEventListener('click', function (e) {
      if (e.target.closest('#addPhotoBtn')) { $('#photoInput').click(); return; }
      var thumb = e.target.closest('.photo-thumb');
      if (thumb) openPhotoView(Number(thumb.dataset.idx));
    });
    $('#photoInput').addEventListener('change', function () {
      var file = this.files && this.files[0];
      this.value = '';
      if (!file) return;
      if (!/^image\//.test(file.type)) { toast('请选择图片文件'); return; }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { openCrop(img, url); };
      img.onerror = function () { URL.revokeObjectURL(url); toast('图片读取失败'); };
      img.src = url;
    });
    var cropStage = $('#cropStage');
    cropStage.addEventListener('pointerdown', function (e) {
      if (!cropState) return;
      dragState = { px: e.clientX, py: e.clientY, x: cropState.x, y: cropState.y };
      try { cropStage.setPointerCapture(e.pointerId); } catch (err) {}
    });
    cropStage.addEventListener('pointermove', function (e) {
      if (!dragState || !cropState) return;
      cropState.x = dragState.x + (e.clientX - dragState.px);
      cropState.y = dragState.y + (e.clientY - dragState.py);
      layoutCrop(false);
    });
    cropStage.addEventListener('pointerup', function () { dragState = null; });
    cropStage.addEventListener('pointercancel', function () { dragState = null; });
    $('#cropZoom').addEventListener('input', function () {
      if (!cropState) return;
      var next = Number(this.value) || 1;
      var prev = cropState.zoom;
      var c = cropState.size / 2;
      var r = next / prev;
      cropState.x = c - (c - cropState.x) * r;
      cropState.y = c - (c - cropState.y) * r;
      cropState.zoom = next;
      layoutCrop(false);
    });
    $('#cropCancelBtn').addEventListener('click', closeCrop);
    $('#cropOkBtn').addEventListener('click', confirmCrop);
    $('#photoViewClose').addEventListener('click', function () {
      $('#photoView').hidden = true;
      viewPhotoIdx = -1;
    });
    $('#photoView').addEventListener('click', function (e) {
      if (e.target === this) {
        this.hidden = true;
        viewPhotoIdx = -1;
      }
    });
    $('#photoViewDelete').addEventListener('click', deletePhoto);
    $('#editItemBtn').addEventListener('click', function () {
      var item = items.find(function (i) { return i.id === activeDetailId; });
      if (item) startEdit(item);
    });
    $('#addBuyBtn').addEventListener('click', function () { appendEvent('buy'); });
    $('#markSoldBtn').addEventListener('click', function () { appendEvent('sale'); });
    $('#undoSaleBtn').addEventListener('click', undoSale);
    $('#deleteItemBtn').addEventListener('click', function () { deleteItem(activeDetailId); });

    $('#exportBtn').addEventListener('click', exportCsv);
    $('#logoutBtn').addEventListener('click', async function () {
      if (!window.confirm('确定退出登录？')) return;
      await cloud.auth.signOut();
      session = null;
      items = [];
      pendingOtp = null;
      resetForm();
      $('#mainView').hidden = true;
      $('#loginView').hidden = false;
    });
  }

  async function boot() {
    bindEvents();
    try {
      var result = await cloud.auth.getSession();
      if (!result.error && result.data) {
        await enterApp(result.data);
        return;
      }
    } catch (e) {
      // 会话不可用时回到登录页
    }
    $('#loginView').hidden = false;
  }

  boot();
})();
