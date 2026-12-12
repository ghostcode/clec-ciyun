import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as echarts from 'echarts'
import 'echarts-wordcloud'
import WordSphere3D from './WordSphere3D'

export interface CloudWord {
  name: string
  /** 视觉权重（决定字号，已做对数映射） */
  value: number
  /** 真实词频（用于 tooltip / 排行） */
  raw?: number
  color: string
}

export type CloudShape =
  | 'circle'
  | 'sphere'
  | 'cardioid'
  | 'diamond'
  | 'triangle'
  | 'pentagon'
  | 'star'

const ECHARTS_SHAPE: Record<CloudShape, string> = {
  circle: 'circle',
  sphere: 'circle',
  cardioid: 'cardioid',
  diamond: 'diamond',
  triangle: 'triangle',
  pentagon: 'pentagon',
  star: 'star',
}

interface Props {
  words: CloudWord[]
  shape?: CloudShape
  height?: number
  sizeRange?: [number, number]
  onPick?: (name: string) => void
}

interface ChartProps {
  data: Array<{
    name: string
    value: number
    raw: number
    textStyle: { color: string }
  }>
  shape: CloudShape
  sizeRange: [number, number]
  onPick?: (name: string) => void
  onReady?: () => void
}

/** ECharts 词云容器。
 *  关键 1：ECharts 会在容器节点里写入自己的 DOM。组件卸载时 cleanup 同步 dispose()，
 *  避免 React 递归删除子树时遇到「节点已不是该父节点的子节点」的 NotFoundError。
 *  因此容器节点必须由本组件独占，React 不在其中渲染任何子元素。
 *  关键 2：用 useLayoutEffect 而非 useEffect——后者在浏览器绘制后才执行，
 *  从球形切过来时容器会先空一帧造成白屏闪烁；layout effect 在绘制前同步完成
 *  init + setOption，切过去的第一帧就是完整词云。 */
function EChartCloud({ data, shape, sizeRange, onPick, onReady }: ChartProps) {
  const boxRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<echarts.ECharts | null>(null)
  const roRef = useRef<ResizeObserver | null>(null)
  const pickRef = useRef(onPick)
  pickRef.current = onPick
  const readyRef = useRef(onReady)
  readyRef.current = onReady
  const didReady = useRef(false)

  // 实例生命周期与 DOM 生命周期完全对齐：挂载时 init，卸载时 dispose。
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const chart = echarts.init(box, undefined, { renderer: 'canvas' })
    chartRef.current = chart
    const handler = (p: { name?: string }) => {
      if (p?.name) pickRef.current?.(p.name)
    }
    chart.on('click', handler)
    const ro = new ResizeObserver(() => chart.resize())
    ro.observe(box)
    roRef.current = ro

    // 首帧绘制完成通知（finished 事件 + 兜底定时器，只报一次）
    const notifyReady = () => {
      if (didReady.current) return
      didReady.current = true
      readyRef.current?.()
    }
    chart.on('finished', notifyReady)
    const fallback = window.setTimeout(notifyReady, 1200)

    return () => {
      window.clearTimeout(fallback)
      chart.off('finished', notifyReady)
      ro.disconnect()
      roRef.current = null
      chart.off('click', handler)
      chart.dispose()
      chartRef.current = null
    }
  }, [])

  // 数据 / 形状变化时只更新 option，不重建实例
  useLayoutEffect(() => {
    const chart = chartRef.current
    if (!chart || !data.length) return
    const mx = Math.max(...data.map((d) => d.value))
    const hi = Math.min(sizeRange[1], Math.max(46, Math.round(30 + Math.log2(mx + 1) * 7)))
    chart.setOption(
      {
        backgroundColor: 'transparent',
        tooltip: {
          show: true,
          confine: true,
          backgroundColor: 'rgba(23,27,34,0.94)',
          borderWidth: 0,
          padding: [10, 14],
          textStyle: { color: '#fff', fontSize: 13 },
          formatter: (p: { name: string; data?: { raw?: number } }) =>
            `<b style="font-size:15px">${p.name}</b><br/><span style="opacity:.7">原文命中 ${p.data?.raw ?? '-'} 次</span>`,
        },
        series: [
          {
            type: 'wordCloud',
            shape: ECHARTS_SHAPE[shape] ?? 'circle',
            keepAspect: false,
            left: 'center',
            top: 'center',
            width: '97%',
            height: '93%',
            sizeRange: [sizeRange[0], hi],
            rotationRange: [0, 0],
            gridSize: 9,
            drawOutOfBound: false,
            shrinkToFit: true,
            layoutAnimation: false,
            textStyle: { fontFamily: '"Noto Serif SC", serif', fontWeight: 600 },
            data,
          },
        ],
      },
      { notMerge: true },
    )
    // 依赖用标量而非 sizeRange 引用：调用方常传内联数组，引用每次都变，
    // 若依赖数组会导致任何重渲染都触发 wordcloud 全量重排（数百 ms 卡顿）。
  }, [data, shape, sizeRange[0], sizeRange[1]])

  return <div ref={boxRef} className="absolute inset-0" />
}

export default function WordCloud({
  words,
  shape = 'circle',
  height = 460,
  sizeRange = [13, 88],
  onPick,
}: Props) {
  const data = useMemo(
    () =>
      words.map((w) => ({
        name: w.name,
        value: w.value,
        raw: w.raw ?? w.value,
        textStyle: { color: w.color },
      })),
    [words],
  )

  const isSphere = shape === 'sphere'

  // 两个词云层各自的首次绘制完成标记。用于初次加载时收起 loading。
  const [sphereReady, setSphereReady] = useState(false)
  const [chartReady, setChartReady] = useState(false)
  const onSphereReady = useCallback(() => setSphereReady(true), [])
  const onChartReady = useCallback(() => setChartReady(true), [])
  // 两层词云渲染的是同一批 words 数据：球形或心形任一画好即代表内容就绪，
  // 就收起 loading（此后永久不再出现，切形状也不会重现）。
  const showLoading = !(sphereReady || chartReady)

  // 稳定传给词球的 sizeRange 引用：形状切换只是 WordCloud 重渲染，
  // 若每次新建数组会让 WordSphere3D 的 effect 误判数据变化而重新测量/重建。
  const sphereRange = useMemo<[number, number]>(
    () => [Math.min(sizeRange[0], 12), Math.min(sizeRange[1], 54)],
    [sizeRange[0], sizeRange[1]],
  )

  // 记住最近一次的非球形形状：球形/心形互切时保持它不变，
  // 避免 EChartCloud 重新 setOption 触发 echarts-wordcloud 的异步重排（会闪白）。
  const chartShapeRef = useRef<CloudShape>(isSphere ? 'cardioid' : shape)
  if (!isSphere) chartShapeRef.current = shape

  // 两层常驻挂载，切换只改显隐：
  //  - ECharts 词云在后台（visibility:hidden 仍有布局尺寸）预先画好，切到心形时零白屏；
  //  - 词球层在非球形时用 display:none，其 IntersectionObserver 会自动停掉 rAF 不空转。
  // DOM 结构恒定，也彻底规避了反复挂载/卸载命令式容器引发的 removeChild 冲突。
  return (
    <div className="relative w-full" style={{ height }}>
      <div className="absolute inset-0" style={{ visibility: isSphere ? 'hidden' : 'visible' }}>
        <EChartCloud
          data={data}
          shape={chartShapeRef.current}
          sizeRange={sizeRange}
          onPick={onPick}
          onReady={onChartReady}
        />
      </div>
      <div className="absolute inset-0" style={{ display: isSphere ? 'block' : 'none' }}>
        <WordSphere3D
          words={words}
          height={height}
          sizeRange={sphereRange}
          onPick={onPick}
          onReady={onSphereReady}
        />
      </div>
      <div
        className="pointer-events-none absolute bottom-2 right-3 rounded-full bg-white/70 px-2.5 py-1 text-[11px] text-[var(--color-ink-faint)] backdrop-blur"
        style={{ display: isSphere ? 'block' : 'none' }}
      >
        拖动旋转 · 单击词条看释义
      </div>
      {/* 初次加载 loading：恒定挂载，球形或心形任一首次绘制完成即淡出，之后不再出现。
          visibility 延迟到淡出结束再切 hidden，保证过渡可见。 */}
      <div
        className={`cloud-loading pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 ${showLoading ? 'is-visible' : ''}`}
        aria-hidden={!showLoading}
      >
        <span className="cloud-spinner" aria-hidden="true" />
        <span className="font-serif text-[12px] tracking-[0.18em] text-[var(--color-ink-faint)]">
          词云绘制中…
        </span>
      </div>
    </div>
  )
}
