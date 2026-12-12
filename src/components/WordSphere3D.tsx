import { useEffect, useMemo, useRef } from 'react'

export interface SphereWord {
  name: string
  /** 视觉权重（已做对数映射） */
  value: number
  raw?: number
  color: string
}

interface Props {
  words: SphereWord[]
  height?: number
  sizeRange?: [number, number]
  onPick?: (name: string) => void
  /** 首帧绘制完成后回调一次，供外层收起 loading */
  onReady?: () => void
}

interface DrawItem {
  name: string
  color: string
  sx: number
  sy: number
  fs: number
  alpha: number
  z: number
  /** 靠近球体边缘时的水平压缩系数，模拟贴在曲面上的透视缩短 */
  squash: number
  /** 100px 基准字号下的归一化宽度，绘制时按字号线性缩放，免去逐帧 measureText */
  unitW: number
}

interface HitRect {
  name: string
  x: number
  y: number
  w: number
  h: number
  z: number
}

const FOV = 6
const BASE_VY = 0.0032 // 基础自转速度（弧度/帧）
const MEASURE_FONT = '600 100px "Noto Serif SC", serif'
const TAU = Math.PI * 2

/** 经纬网格的模型坐标（单位球面），只计算一次，每帧仅做旋转与投影 */
const GRID: number[][][] = (() => {
  const rings: number[][][] = []
  const seg = 72
  for (const deg of [-60, -30, 0, 30, 60]) {
    const lat = (deg * Math.PI) / 180
    const y = Math.sin(lat)
    const r = Math.cos(lat)
    const ring: number[][] = []
    for (let i = 0; i <= seg; i++) {
      const t = (i / seg) * TAU
      ring.push([r * Math.cos(t), y, r * Math.sin(t)])
    }
    rings.push(ring)
  }
  for (const deg of [0, 30, 60, 90, 120, 150]) {
    const lon = (deg * Math.PI) / 180
    const ring: number[][] = []
    for (let i = 0; i <= seg; i++) {
      const p = (i / seg) * TAU
      ring.push([Math.sin(p) * Math.cos(lon), Math.cos(p), Math.sin(p) * Math.sin(lon)])
    }
    rings.push(ring)
  }
  return rings
})()

/** 尊重系统「减弱动态效果」设置：静止渲染一帧，不自动旋转 */
function prefersReducedMotion() {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

/** 斐波那契球面分布 + 透视投影，纯 canvas 2D 实现词贴合球面的真 3D 词球 */
export default function WordSphere3D({ words, height = 540, sizeRange = [12, 52], onPick, onReady }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const pickRef = useRef(onPick)
  pickRef.current = onPick
  const readyRef = useRef(onReady)
  readyRef.current = onReady
  const didReady = useRef(false)

  const dataRef = useRef<SphereWord[]>([])
  const pointsRef = useRef<Array<{ x: number; y: number; z: number }>>([])
  const fontRef = useRef<number[]>([])
  /** 每个词在 100px 字号下的宽度 / 100；字体加载完成后会重测一次 */
  const unitWidthRef = useRef<number[]>([])
  const rectsRef = useRef<HitRect[]>([])
  const itemsRef = useRef<DrawItem[]>([])

  const drawRef = useRef<(() => void) | null>(null)
  const stillRef = useRef(false)

  const st = useRef({
    rotY: 0.6,
    rotX: -0.16,
    vY: BASE_VY,
    vX: 0,
    dragging: false,
    moved: false,
    lastX: 0,
    lastY: 0,
    mx: -1,
    my: -1,
    hover: null as string | null,
  })

  /** 词 → 球面点：大词优先占据赤道（视觉重心） */
  const sorted = useMemo(() => [...words].sort((a, b) => b.value - a.value), [words])

  useEffect(() => {
    dataRef.current = sorted
    const n = Math.max(sorted.length, 1)
    const pts: Array<{ x: number; y: number; z: number }> = []
    for (let i = 0; i < n; i++) {
      const y = 1 - (2 * i + 1) / n
      const r = Math.sqrt(Math.max(0, 1 - y * y))
      const phi = i * Math.PI * (3 - Math.sqrt(5)) // 黄金角
      pts.push({ x: Math.cos(phi) * r, y, z: Math.sin(phi) * r })
    }
    // 按 |y| 升序：越靠近赤道越先被大词占用
    pointsRef.current = pts
      .map((p, i) => ({ p, k: Math.abs(p.y), i }))
      .sort((a, b) => a.k - b.k)
      .map((o) => o.p)

    const vals = sorted.map((w) => w.value)
    const mx = Math.max(...vals, 1)
    const mn = Math.min(...vals, 0)
    fontRef.current = vals.map((v) => {
      const t = mx === mn ? 1 : (v - mn) / (mx - mn)
      return sizeRange[0] + (sizeRange[1] - sizeRange[0]) * Math.pow(t, 0.85)
    })

    // 文本宽度只在数据/字号变化时测量一次，不再每帧 measureText
    const measure = () => {
      const canvas = canvasRef.current
      const ctx = canvas?.getContext('2d')
      if (!ctx) return
      ctx.font = MEASURE_FONT
      unitWidthRef.current = sorted.map((w) => ctx.measureText(w.name).width / 100)
    }
    measure()

    // Web Font 异步就绪后重测，避免命中框按 fallback 字体宽度计算而偏移
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      let cancelled = false
      document.fonts.ready.then(() => {
        if (cancelled) return
        measure()
        // 静止模式没有渲染循环，需手动刷新一帧让命中框对齐新字体；
        // 动画模式下下一帧自然会用到新宽度，避免触发双重循环
        if (stillRef.current) drawRef.current?.()
      })
      return () => {
        cancelled = true
      }
    }
  }, [sorted, sizeRange])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    let raf = 0
    let scheduled = false
    let drawn = false
    let pageVisible = !document.hidden
    let inView = true
    const still = prefersReducedMotion()
    stillRef.current = still

    // 仅在「页面可见 + 词球在视口内 + 非静止模式」下推进动画帧
    const schedule = () => {
      if (scheduled || (still && drawn) || !pageVisible || !inView) return
      scheduled = true
      raf = requestAnimationFrame(draw)
    }
    const stop = () => {
      if (scheduled) {
        cancelAnimationFrame(raf)
        scheduled = false
      }
    }

    const draw = () => {
      scheduled = false
      drawn = true
      const s = st.current
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const W = canvas.clientWidth
      const H = canvas.clientHeight
      if (!W || !H) {
        schedule()
        return
      }
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
        canvas.width = Math.round(W * dpr)
        canvas.height = Math.round(H * dpr)
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, W, H)

      if (!s.dragging && !still) {
        // 惯性衰减后回到基础自转
        s.vY += (BASE_VY - s.vY) * 0.05
        s.vX *= 0.9
        s.rotY += s.vY
        s.rotX = Math.max(-0.85, Math.min(0.85, s.rotX + s.vX))
      }

      const R = Math.min(W, H) * 0.42
      const cx = W / 2
      const cy = H / 2
      const cosY = Math.cos(s.rotY)
      const sinY = Math.sin(s.rotY)
      const cosX = Math.cos(s.rotX)
      const sinX = Math.sin(s.rotX)

      // ---- 1. 球体：阴影 + 径向渐变，与词共用同一半径 R ----
      ctx.save()
      ctx.shadowColor = 'rgba(74,56,20,0.32)'
      ctx.shadowBlur = 26
      ctx.shadowOffsetY = 14
      ctx.beginPath()
      ctx.arc(cx, cy, R, 0, TAU)
      ctx.fillStyle = '#f3ecdd'
      ctx.fill()
      ctx.restore()

      const glow = ctx.createRadialGradient(cx - R * 0.32, cy - R * 0.34, R * 0.04, cx, cy, R * 1.04)
      glow.addColorStop(0, '#fffdf7')
      glow.addColorStop(0.52, '#f3ecdd')
      glow.addColorStop(0.82, '#e2d9c3')
      glow.addColorStop(1, '#cfc3a5')
      ctx.beginPath()
      ctx.arc(cx, cy, R, 0, TAU)
      ctx.fillStyle = glow
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = 'rgba(122,100,62,0.28)'
      ctx.stroke()

      // ---- 2. 经纬网格：只画朝向镜头的半圈，随球体一起旋转 ----
      ctx.save()
      ctx.lineWidth = 0.8
      ctx.strokeStyle = 'rgba(122,100,62,0.14)'
      for (const ring of GRID) {
        ctx.beginPath()
        let pen = false
        for (let i = 0; i < ring.length; i++) {
          const p = ring[i]
          const x1 = p[0] * cosY + p[2] * sinY
          const z1 = -p[0] * sinY + p[2] * cosY
          const y1 = p[1] * cosX - z1 * sinX
          const z2 = p[1] * sinX + z1 * cosX
          if (z2 > 0) {
            const k = FOV / (FOV - z2)
            const sx = cx + x1 * R * k
            const sy = cy - y1 * R * k
            if (!pen) {
              ctx.moveTo(sx, sy)
              pen = true
            } else {
              ctx.lineTo(sx, sy)
            }
          } else {
            pen = false
          }
        }
        ctx.stroke()
      }
      ctx.restore()

      // ---- 3. 词：只渲染正面半球，贴着球面随旋转转入/转出 ----
      // 复用数组与对象，避免每帧分配上百个临时对象触发 GC
      const items = itemsRef.current
      let ni = 0
      const pts = pointsRef.current
      const ws = dataRef.current
      for (let i = 0; i < ws.length && i < pts.length; i++) {
        const p = pts[i]
        const x1 = p.x * cosY + p.z * sinY
        const z1 = -p.x * sinY + p.z * cosY
        const y1 = p.y * cosX - z1 * sinX
        const z2 = p.y * sinX + z1 * cosX
        if (z2 <= 0) continue // 背面词被球体挡住

        const k = FOV / (FOV - z2)
        const sx = cx + x1 * R * k
        const sy = cy - y1 * R * k
        const fs = fontRef.current[i] * k * 0.8
        if (fs < 6) continue
        // 靠近边缘（z2→0）淡出，营造词绕到球背面的观感
        const rimFade = Math.min(1, z2 / 0.26)
        const alpha = rimFade * (0.6 + 0.4 * z2)
        if (alpha < 0.06) continue
        const squash = 0.62 + 0.38 * z2

        const item =
          items[ni] ??
          (items[ni] = {
            name: '', color: '', sx: 0, sy: 0, fs: 0, alpha: 0, z: 0, squash: 1, unitW: 0,
          })
        item.name = ws[i].name
        item.color = ws[i].color
        item.sx = sx
        item.sy = sy
        item.fs = fs
        item.alpha = alpha
        item.z = z2
        item.squash = squash
        item.unitW = unitWidthRef.current[i] ?? 0
        ni++
      }
      items.length = ni
      items.sort((a, b) => a.z - b.z) // 远的先画，靠近球心的词覆盖在边缘词之上

      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const rects = rectsRef.current
      let nr = 0
      let hovered: string | null = null

      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        const isHover = s.hover === it.name
        const drawFs = isHover ? it.fs * 1.12 : it.fs
        ctx.globalAlpha = isHover ? 1 : it.alpha
        ctx.font = `600 ${drawFs.toFixed(1)}px "Noto Serif SC", serif`
        ctx.fillStyle = it.color
        if (isHover) {
          ctx.shadowColor = 'rgba(255,255,255,0.9)'
          ctx.shadowBlur = 8
        } else {
          ctx.shadowBlur = 0
        }
        ctx.save()
        ctx.translate(it.sx, it.sy)
        ctx.scale(it.squash, 1)
        ctx.fillText(it.name, 0, 0)
        ctx.restore()
        ctx.shadowBlur = 0

        // 宽度由预测量按字号与压缩系数缩放得到，与逐帧 measureText 视觉等价
        const w = it.unitW * drawFs * it.squash
        const h = drawFs * 1.05
        // 边缘几乎透明、看不见的词不参与命中检测
        if (it.z > 0.14) {
          const rect =
            rects[nr] ?? (rects[nr] = { name: '', x: 0, y: 0, w: 0, h: 0, z: 0 })
          rect.name = it.name
          rect.x = it.sx - w / 2
          rect.y = it.sy - h / 2
          rect.w = w
          rect.h = h
          rect.z = it.z
          nr++
        }
      }
      rects.length = nr
      ctx.globalAlpha = 1

      // hover 命中（从最近的一层往前找）
      if (s.mx >= 0 && s.my >= 0 && !s.dragging) {
        for (let i = rects.length - 1; i >= 0; i--) {
          const r = rects[i]
          if (s.mx >= r.x && s.mx <= r.x + r.w && s.my >= r.y && s.my <= r.y + r.h) {
            hovered = r.name
            break
          }
        }
      }
      s.hover = hovered
      const cursor = hovered ? 'pointer' : s.dragging ? 'grabbing' : 'grab'
      if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor

      // 首帧真正画出内容后再通知外层收起 loading（只报一次）
      if (!didReady.current) {
        didReady.current = true
        readyRef.current?.()
      }

      schedule()
    }

    drawRef.current = draw
    schedule()

    // 标签页切到后台、或词球滚出视口时暂停渲染，避免无意义的 CPU/GPU 占用
    const onVisibility = () => {
      pageVisible = !document.hidden
      if (pageVisible) schedule()
      else stop()
    }
    document.addEventListener('visibilitychange', onVisibility)

    let io: IntersectionObserver | null = null
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          inView = entries.some((e) => e.isIntersecting)
          if (inView) schedule()
          else stop()
        },
        { rootMargin: '80px' },
      )
      io.observe(canvas)
    }

    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
      io?.disconnect()
      drawRef.current = null
    }
  }, [])

  // ---------------- 交互：拖拽旋转 + 点击选取 ----------------
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const s = st.current

    const onDown = (e: PointerEvent) => {
      s.dragging = true
      s.moved = false
      s.lastX = e.clientX
      s.lastY = e.clientY
      canvas.setPointerCapture(e.pointerId)
    }
    const onMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect()
      s.mx = e.clientX - rect.left
      s.my = e.clientY - rect.top
      if (!s.dragging) return
      const dx = e.clientX - s.lastX
      const dy = e.clientY - s.lastY
      if (Math.abs(dx) + Math.abs(dy) > 2) s.moved = true
      s.lastX = e.clientX
      s.lastY = e.clientY
      const ndy = dy * 0.005
      s.rotY += dx * 0.005
      s.rotX = Math.max(-0.85, Math.min(0.85, s.rotX - ndy))
      s.vY = dx * 0.005
      s.vX = -ndy
      if (stillRef.current) drawRef.current?.()
    }
    const onUp = (e: PointerEvent) => {
      if (s.dragging && !s.moved && pickRef.current) {
        const rect = canvas.getBoundingClientRect()
        const x = e.clientX - rect.left
        const y = e.clientY - rect.top
        const rects = rectsRef.current
        for (let i = rects.length - 1; i >= 0; i--) {
          const r = rects[i]
          if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
            pickRef.current(r.name)
            break
          }
        }
      }
      s.dragging = false
      if (stillRef.current) drawRef.current?.()
      try {
        canvas.releasePointerCapture(e.pointerId)
      } catch {
        /* noop */
      }
    }
    const onLeave = () => {
      s.mx = -1
      s.my = -1
      s.dragging = false
    }
    const onWheel = (e: WheelEvent) => {
      // 滚轮微调俯仰
      e.preventDefault()
      s.rotX = Math.max(-0.85, Math.min(0.85, s.rotX + e.deltaY * 0.0006))
      if (stillRef.current) drawRef.current?.()
    }

    canvas.addEventListener('pointerdown', onDown)
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointerleave', onLeave)
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      canvas.removeEventListener('pointerdown', onDown)
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointerleave', onLeave)
      canvas.removeEventListener('wheel', onWheel)
    }
  }, [])

  return <canvas ref={canvasRef} style={{ width: '100%', height, display: 'block', touchAction: 'none' }} />
}
