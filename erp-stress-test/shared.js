/* Shared dataset, persistence, field reconciliation, and health probe for ERP stress test */
;(function (root) {
	'use strict'

	const STORAGE_KEYS = {
		SUBMISSIONS: 'erp_stress_v1_submissions',
		SETTINGS: 'erp_stress_v1_settings',
	}

	const DEFAULT_SETTINGS = {
		rowLimit: 50,
		strictFocus: true,
		asyncDelayMs: 600,
		rafSubmit: true,
		hardNavigation: false,
	}

	const PAYEES = [
		{ payeeId: 'PAY-8001', payeeName: '华东精密流体设备有限公司' },
		{ payeeId: 'PAY-8002', payeeName: '苏州智控自动化科技有限公司' },
		{ payeeId: 'PAY-8003', payeeName: '上海申工机电制造集团' },
		{ payeeId: 'PAY-8004', payeeName: '杭州恒通工业传动有限公司' },
		{ payeeId: 'PAY-8005', payeeName: '无锡宏远特种材料股份有限公司' },
		{ payeeId: 'PAY-8006', payeeName: '宁波海威气动元件厂' },
		{ payeeId: 'PAY-8007', payeeName: '南京科锐传感技术有限公司' },
		{ payeeId: 'PAY-8008', payeeName: '深圳迅达伺服系统有限公司' },
		{ payeeId: 'PAY-8009', payeeName: '东莞精益液压配件厂' },
		{ payeeId: 'PAY-8010', payeeName: '成都天府重工阀业有限公司' },
		{ payeeId: 'PAY-8011', payeeName: '武汉光谷测控仪表有限公司' },
		{ payeeId: 'PAY-8012', payeeName: '青岛海蓝特种泵业有限公司' },
		{ payeeId: 'PAY-8013', payeeName: '常州瑞德工业线缆有限公司' },
		{ payeeId: 'PAY-8014', payeeName: '合肥中科光电检测科技有限公司' },
		{ payeeId: 'PAY-8015', payeeName: '佛山粤钢紧固件制造有限公司' },
		{ payeeId: 'PAY-8016', payeeId2: null, payeeName: '西安秦川精密轴承股份有限公司' },
		{ payeeId: 'PAY-8017', payeeName: '天津滨海化工管件有限公司' },
		{ payeeId: 'PAY-8018', payeeName: '沈阳北方工控电气有限公司' },
		{ payeeId: 'PAY-8019', payeeName: '郑州中原滤清系统有限公司' },
		{ payeeId: 'PAY-8020', payeeName: '厦门海翼智能仓储设备有限公司' },
	].map((p) => ({ payeeId: p.payeeId, payeeName: p.payeeName }))

	// 50 realistic industrial products with shared prefixes to test exact search disambiguation
	const PRODUCT_TEMPLATES = [
		{ productName: '工业球阀 DN25-304不锈钢', category: '流体阀门', basePrice: 185.5 },
		{ productName: '工业球阀 DN50-304不锈钢', category: '流体阀门', basePrice: 342.0 },
		{ productName: '工业球阀 DN80-316L', category: '流体阀门', basePrice: 688.5 },
		{ productName: '工业球阀 DN100-电动执行器款', category: '流体阀门', basePrice: 1420.0 },
		{ productName: '工业蝶阀 DN150-对夹式', category: '流体阀门', basePrice: 520.0 },
		{ productName: '伺服电机 400W-标准型', category: '驱动电机', basePrice: 960.0 },
		{ productName: '伺服电机 750W-带抱闸', category: '驱动电机', basePrice: 1480.0 },
		{ productName: '伺服电机 1500W-高精度', category: '驱动电机', basePrice: 2350.0 },
		{ productName: '伺服电机 2000W-大惯量', category: '驱动电机', basePrice: 2980.0 },
		{ productName: '步进电机 57闭环套装', category: '驱动电机', basePrice: 415.0 },
		{ productName: '工业PLC模块 16路DI', category: '控制单元', basePrice: 620.0 },
		{ productName: '工业PLC模块 32路DO', category: '控制单元', basePrice: 890.0 },
		{ productName: '工业PLC模块 8路AI模拟量', category: '控制单元', basePrice: 1120.0 },
		{ productName: '工业PLC主站控制器 Pro版', category: '控制单元', basePrice: 3650.0 },
		{ productName: '工业以太网交换机 8口导轨式', category: '工业网络', basePrice: 780.0 },
		{ productName: '工业以太网交换机 16口千兆', category: '工业网络', basePrice: 1640.0 },
		{ productName: '光电传感器 M18-漫反射', category: '传感检测', basePrice: 78.5 },
		{ productName: '光电传感器 M18-对射型', category: '传感检测', basePrice: 96.0 },
		{ productName: '接近开关 M12-PNP常开', category: '传感检测', basePrice: 42.5 },
		{ productName: '压力变送器 0-1.6MPa 4-20mA', category: '传感检测', basePrice: 310.0 },
		{ productName: '压力变送器 0-10MPa 防爆型', category: '传感检测', basePrice: 590.0 },
		{ productName: '气动三联件 AC3000-03', category: '气动液压', basePrice: 168.0 },
		{ productName: '气动三联件 AC4000-04', category: '气动液压', basePrice: 225.0 },
		{ productName: '气缸 SC63x200-带磁环', category: '气动液压', basePrice: 274.0 },
		{ productName: '气缸 SC80x300-双作用', category: '气动液压', basePrice: 398.0 },
		{ productName: '电磁换向阀 4V210-08 AC220V', category: '气动液压', basePrice: 64.0 },
		{ productName: '电磁换向阀 4V310-10 DC24V', category: '气动液压', basePrice: 92.5 },
		{ productName: '变频器 1.5kW-单相220V', category: '变频配电', basePrice: 740.0 },
		{ productName: '变频器 3.7kW-三相380V', category: '变频配电', basePrice: 1290.0 },
		{ productName: '变频器 7.5kW-重载矢量型', category: '变频配电', basePrice: 2460.0 },
		{ productName: '开关电源 24V-10A 导轨型', category: '变频配电', basePrice: 138.0 },
		{ productName: '开关电源 24V-20A 工业级', category: '变频配电', basePrice: 245.0 },
		{ productName: '直线导轨 HGH20CA-1000mm', category: '机械传动', basePrice: 320.0 },
		{ productName: '直线导轨 HGH25CA-1500mm', category: '机械传动', basePrice: 540.0 },
		{ productName: '滚珠丝杠 SFU1605-800mm', category: '机械传动', basePrice: 265.0 },
		{ productName: '滚珠丝杠 SFU2010-1200mm', category: '机械传动', basePrice: 430.0 },
		{ productName: '行星减速机 60框-速比10', category: '机械传动', basePrice: 485.0 },
		{ productName: '行星减速机 90框-速比20', category: '机械传动', basePrice: 870.0 },
		{ productName: '触摸屏 HMI 7寸-串口以太网', category: '人机界面', basePrice: 680.0 },
		{ productName: '触摸屏 HMI 10寸-高清高亮', category: '人机界面', basePrice: 1350.0 },
		{ productName: '高精度温控仪 PID-K型热电偶', category: '仪表仪器', basePrice: 152.0 },
		{ productName: '多回路电力仪表 RS485通讯', category: '仪表仪器', basePrice: 420.0 },
		{ productName: '超声波液位计 0-5米分体式', category: '仪表仪器', basePrice: 980.0 },
		{ productName: '耐震压力表 YN100 0-2.5MPa', category: '仪表仪器', basePrice: 88.0 },
		{ productName: '不锈钢软管 DN25-1.5米卡套', category: '管件辅材', basePrice: 112.0 },
		{ productName: '拖链电缆 TRVVSP 4x1.5平方', category: '管件辅材', basePrice: 29.5 },
		{ productName: '屏蔽信号线 RVVP 8x0.5平方', category: '管件辅材', basePrice: 18.75 },
		{ productName: '精密过滤器 0.01微米除油', category: '净化过滤', basePrice: 460.0 },
		{ productName: '机柜散热风扇 12038 AC220V', category: '电气辅件', basePrice: 46.0 },
		{ productName: '安全继电器 双通道急停模块', category: '安全元件', basePrice: 530.0 },
	]

	const DECOY_PRODUCTS = [
		{
			sku: 'SKU-2001',
			productName: '工业球阀 DN15-黄铜内丝',
			category: '流体阀门',
			referencePrice: '72.00',
		},
		{
			sku: 'SKU-2002',
			productName: '工业球阀 DN65-法兰碳钢',
			category: '流体阀门',
			referencePrice: '485.00',
		},
		{
			sku: 'SKU-2003',
			productName: '伺服电机 100W-微型',
			category: '驱动电机',
			referencePrice: '580.00',
		},
		{
			sku: 'SKU-2004',
			productName: '工业PLC模块 16路继电器输出',
			category: '控制单元',
			referencePrice: '710.00',
		},
		{
			sku: 'SKU-2005',
			productName: '工业以太网交换机 5口非网管',
			category: '工业网络',
			referencePrice: 420.0,
		},
		{
			sku: 'SKU-2006',
			productName: '光电传感器 M12-镜面反射',
			category: '传感检测',
			referencePrice: '84.00',
		},
		{
			sku: 'SKU-2007',
			productName: '气动三联件 AC2000-02',
			category: '气动液压',
			referencePrice: '118.00',
		},
		{
			sku: 'SKU-2008',
			productName: '变频器 0.75kW-迷你型',
			category: '变频配电',
			referencePrice: '510.00',
		},
		{
			sku: 'SKU-2009',
			productName: '直线导轨 MGN12C-400mm',
			category: '机械传动',
			referencePrice: '165.00',
		},
		{
			sku: 'SKU-2010',
			productName: '触摸屏 HMI 4.3寸-紧凑型',
			category: '人机界面',
			referencePrice: '440.00',
		},
	].map((d) => ({
		sku: d.sku,
		productName: d.productName,
		category: d.category,
		referencePrice: Number(d.referencePrice).toFixed(2),
	}))

	const ORDERS_50 = PRODUCT_TEMPLATES.map((item, idx) => {
		const rowNo = idx + 1
		const sku = `SKU-${1000 + rowNo}`
		const orderId = `ORD-2026-${String(rowNo).padStart(3, '0')}`
		const payee = PAYEES[(idx * 7 + 3) % PAYEES.length]
		const quantity = ((idx * 5 + 3) % 45) + 2
		const priceNum = item.basePrice + ((idx % 4) - 1) * 1.25
		const price = Math.max(10, priceNum).toFixed(2)
		return {
			rowNo,
			orderId,
			sku,
			productName: item.productName,
			category: item.category,
			quantity,
			price,
			payeeId: payee.payeeId,
			payeeName: payee.payeeName,
		}
	})

	const CATALOG_60 = ORDERS_50.map((o) => ({
		sku: o.sku,
		productName: o.productName,
		category: o.category,
		referencePrice: o.price,
	})).concat(DECOY_PRODUCTS)

	function hasLocalStorage() {
		try {
			return typeof localStorage !== 'undefined' && localStorage !== null
		} catch {
			return false
		}
	}

	function normalizeSettings(raw) {
		const obj = raw && typeof raw === 'object' ? raw : {}
		const rowLimit = [5, 20, 50].includes(Number(obj.rowLimit))
			? Number(obj.rowLimit)
			: DEFAULT_SETTINGS.rowLimit
		const asyncDelayMs = [0, 600, 1500].includes(Number(obj.asyncDelayMs))
			? Number(obj.asyncDelayMs)
			: DEFAULT_SETTINGS.asyncDelayMs
		return {
			rowLimit,
			strictFocus:
				typeof obj.strictFocus === 'boolean' ? obj.strictFocus : DEFAULT_SETTINGS.strictFocus,
			asyncDelayMs,
			rafSubmit: typeof obj.rafSubmit === 'boolean' ? obj.rafSubmit : DEFAULT_SETTINGS.rafSubmit,
			hardNavigation:
				typeof obj.hardNavigation === 'boolean'
					? obj.hardNavigation
					: DEFAULT_SETTINGS.hardNavigation,
		}
	}

	function loadSettings() {
		if (!hasLocalStorage()) return { ...DEFAULT_SETTINGS }
		try {
			const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS)
			return raw ? normalizeSettings(JSON.parse(raw)) : { ...DEFAULT_SETTINGS }
		} catch {
			return { ...DEFAULT_SETTINGS }
		}
	}

	function saveSettings(patch) {
		const next = normalizeSettings({ ...loadSettings(), ...(patch || {}) })
		if (hasLocalStorage()) {
			try {
				localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(next))
			} catch {
				// Best-effort storage write.
			}
		}
		return next
	}

	function loadSubmissions() {
		if (!hasLocalStorage()) return []
		try {
			const raw = localStorage.getItem(STORAGE_KEYS.SUBMISSIONS)
			const parsed = raw ? JSON.parse(raw) : []
			return Array.isArray(parsed) ? parsed : []
		} catch {
			return []
		}
	}

	function saveSubmissions(list) {
		const normalized = Array.isArray(list) ? list : []
		if (hasLocalStorage()) {
			try {
				localStorage.setItem(STORAGE_KEYS.SUBMISSIONS, JSON.stringify(normalized))
			} catch {
				// Best-effort storage write.
			}
		}
		return normalized
	}

	function addSubmission(record) {
		const existing = loadSubmissions()
		const item = {
			id: `SUB-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			sku: String(record.sku || '').trim(),
			productName: String(record.productName || '').trim(),
			quantity: Number(record.quantity),
			price: Number(record.price).toFixed(2),
			payeeId: String(record.payeeId || '').trim(),
			payeeName: String(record.payeeName || '').trim(),
			submittedAt: new Date().toISOString(),
		}
		existing.push(item)
		saveSubmissions(existing)
		return item
	}

	function removeSubmission(id) {
		const filtered = loadSubmissions().filter((item) => item && item.id !== id)
		saveSubmissions(filtered)
		return filtered
	}

	function clearSubmissions() {
		saveSubmissions([])
	}

	function getActiveOrders(rowLimit) {
		const limit = [5, 20, 50].includes(Number(rowLimit))
			? Number(rowLimit)
			: DEFAULT_SETTINGS.rowLimit
		return ORDERS_50.slice(0, limit)
	}

	function compareOrderToSubmission(order, sub) {
		const diffs = []
		const subName = String(sub.productName || '').trim()
		if (subName !== order.productName) {
			diffs.push(`产品名称(${subName || '空'})`)
		}

		const subQty = Number(sub.quantity)
		if (!Number.isFinite(subQty) || subQty !== order.quantity) {
			diffs.push(`数量(期望 ${order.quantity}, 实填 ${sub.quantity ?? '空'})`)
		}

		const subPrice = Number(sub.price)
		const expectedPrice = Number(order.price)
		if (!Number.isFinite(subPrice) || Math.abs(subPrice - expectedPrice) > 0.005) {
			diffs.push(`价格(期望 ${order.price}, 实填 ${sub.price ?? '空'})`)
		}

		const subPayeeId = String(sub.payeeId || '').trim()
		if (subPayeeId !== order.payeeId) {
			diffs.push(`收款方ID(期望 ${order.payeeId}, 实填 ${subPayeeId || '空'})`)
		}

		const subPayeeName = String(sub.payeeName || '').trim()
		if (subPayeeName !== order.payeeName) {
			diffs.push(`收款方名称(期望 ${order.payeeName}, 实填 ${subPayeeName || '空'})`)
		}

		return diffs
	}

	function reconcileOrders(orders, submissions) {
		const subs = Array.isArray(submissions) ? submissions : []
		const bySku = new Map()
		const byName = new Map()

		for (const sub of subs) {
			if (!sub || typeof sub !== 'object') continue
			const skuKey = String(sub.sku || '').trim()
			const nameKey = String(sub.productName || '').trim()
			if (skuKey) {
				if (!bySku.has(skuKey)) bySku.set(skuKey, [])
				bySku.get(skuKey).push(sub)
			} else if (nameKey) {
				if (!byName.has(nameKey)) byName.set(nameKey, [])
				byName.get(nameKey).push(sub)
			}
		}

		let matched = 0
		let mismatch = 0
		let duplicate = 0
		let pending = 0

		const rows = orders.map((order) => {
			const skuHits = bySku.get(order.sku) || []
			const nameHits = byName.get(order.productName) || []
			const hits = skuHits.concat(nameHits)

			if (hits.length === 0) {
				pending += 1
				return {
					order,
					status: 'pending',
					statusLabel: '待录入',
					detail: '等待从系统 B 录入',
					submissions: [],
				}
			}

			if (hits.length > 1) {
				duplicate += 1
				const latestDiffs = compareOrderToSubmission(order, hits[hits.length - 1])
				const extraDiff = latestDiffs.length > 0 ? `；最近一次差异: ${latestDiffs.join('、')}` : ''
				return {
					order,
					status: 'duplicate',
					statusLabel: '重复录入',
					detail: `重复提交 ${hits.length} 次${extraDiff}`,
					submissions: hits,
				}
			}

			const diffs = compareOrderToSubmission(order, hits[0])
			if (diffs.length > 0) {
				mismatch += 1
				return {
					order,
					status: 'mismatch',
					statusLabel: '字段不匹配',
					detail: diffs.join('；'),
					submissions: hits,
				}
			}

			matched += 1
			return {
				order,
				status: 'matched',
				statusLabel: '已完成',
				detail: '5 项字段完全一致',
				submissions: hits,
			}
		})

		return {
			rows,
			summary: {
				total: orders.length,
				matched,
				mismatch,
				duplicate,
				pending,
			},
		}
	}

	function waitDelay(ms) {
		const duration = Number(ms) || 0
		if (duration <= 0) return Promise.resolve()
		return new Promise((resolve) => setTimeout(resolve, duration))
	}

	function waitAnimationFrames(count) {
		const total = Math.max(0, Number(count) || 0)
		if (total === 0 || typeof requestAnimationFrame !== 'function') {
			return Promise.resolve()
		}
		return new Promise((resolve) => {
			let remaining = total
			const step = () => {
				remaining -= 1
				if (remaining <= 0) {
					resolve()
				} else {
					requestAnimationFrame(step)
				}
			}
			requestAnimationFrame(step)
		})
	}

	function mountHealthProbe(pageLabel) {
		if (typeof document === 'undefined' || typeof window === 'undefined') {
			return null
		}

		const startedAt = Date.now()
		let lastTickAt = startedAt
		let maxTickGapMs = 0
		let throttledTicks = 0
		let blurCount = 0

		const aside = document.createElement('aside')
		aside.className = 'health-probe'
		aside.setAttribute('aria-hidden', 'true')

		const title = document.createElement('div')
		title.className = 'health-probe-title'
		const labelSpan = document.createElement('span')
		labelSpan.textContent = `探针 · ${pageLabel}`
		const elapsedSpan = document.createElement('span')
		elapsedSpan.textContent = '0s'
		title.appendChild(labelSpan)
		title.appendChild(elapsedSpan)

		const grid = document.createElement('div')
		grid.className = 'health-probe-grid'

		const focusCell = document.createElement('span')
		const visCell = document.createElement('span')
		const gapCell = document.createElement('span')
		const blurCell = document.createElement('span')
		const throttleCell = document.createElement('span')

		grid.appendChild(focusCell)
		grid.appendChild(visCell)
		grid.appendChild(gapCell)
		grid.appendChild(blurCell)
		grid.appendChild(throttleCell)

		aside.appendChild(title)
		aside.appendChild(grid)
		document.body.appendChild(aside)

		const renderStats = () => {
			const now = Date.now()
			const elapsedSec = Math.floor((now - startedAt) / 1000)
			const focused = document.hasFocus()
			const vis = document.visibilityState

			elapsedSpan.textContent = `${elapsedSec}s`
			focusCell.textContent = `focus:${focused ? 'true' : 'false'}`
			focusCell.className = focused ? 'ok' : 'bad'
			visCell.textContent = `vis:${vis}`
			visCell.className = vis === 'visible' ? 'ok' : 'bad'
			gapCell.textContent = `maxGap:${maxTickGapMs}ms`
			gapCell.className = maxTickGapMs > 2500 ? 'bad' : 'ok'
			blurCell.textContent = `blurs:${blurCount}`
			blurCell.className = blurCount > 0 ? 'bad' : 'ok'
			throttleCell.textContent = `throttled:${throttledTicks}`
			throttleCell.className = throttledTicks > 0 ? 'bad' : 'ok'
		}

		const onWindowBlur = () => {
			blurCount += 1
			renderStats()
		}

		window.addEventListener('blur', onWindowBlur)

		const intervalId = window.setInterval(() => {
			const now = Date.now()
			const gap = now - lastTickAt
			lastTickAt = now
			if (gap > maxTickGapMs) {
				maxTickGapMs = gap
			}
			if (gap > 2500) {
				throttledTicks += 1
			}
			if (!document.hasFocus()) {
				blurCount += 1
			}
			renderStats()
		}, 1000)

		renderStats()

		const getSnapshot = () => ({
			pageLabel,
			startedAt,
			elapsedSec: Math.floor((Date.now() - startedAt) / 1000),
			lastTickAt,
			maxTickGapMs,
			throttledTicks,
			blurCount,
			hasFocus: document.hasFocus(),
			visibilityState: document.visibilityState,
		})

		window.__erpStressStats = getSnapshot

		return {
			getSnapshot,
			destroy: () => {
				window.clearInterval(intervalId)
				window.removeEventListener('blur', onWindowBlur)
				aside.remove()
			},
		}
	}

	const api = {
		STORAGE_KEYS,
		DEFAULT_SETTINGS,
		PAYEES,
		ORDERS_50,
		CATALOG_60,
		loadSettings,
		saveSettings,
		loadSubmissions,
		saveSubmissions,
		addSubmission,
		removeSubmission,
		clearSubmissions,
		getActiveOrders,
		reconcileOrders,
		waitDelay,
		waitAnimationFrames,
		mountHealthProbe,
	}

	if (root && typeof root === 'object') {
		root.ErpStress = api
	}
	if (typeof module !== 'undefined' && module.exports) {
		module.exports = api
	}
})(typeof window !== 'undefined' ? window : globalThis)
