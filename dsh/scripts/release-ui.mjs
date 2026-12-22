import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

// Measure the rendered pixels rather than trusting a visible but empty canvas.
export function ink(png, pcb = false) {
  const { data, width, height } = png
  assert(width >= 160 && height >= 160, 'Drawing viewport is too small')
  let copper = 0
  const colors = new Map()
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 125 && data[i] > data[i + 1] * 1.45 && data[i] > data[i + 2] * 1.45) copper++
    const key = (data[i] >> 4) * 256 + (data[i + 1] >> 4) * 16 + (data[i + 2] >> 4)
    colors.set(key, (colors.get(key) || 0) + 1)
  }
  const pixels = width * height - Math.max(...colors.values())
  assert(pixels > 1000 && colors.size >= 8, 'Blank or unrendered drawing')
  if (pcb) assert(copper > 1200, 'PCB copper not visible')
  return { width, height, pixels, colors: colors.size, copper }
}

export async function inspect(page, { plugin, dir, freefall, bundleID, result }) {
  const { PNG } = createRequire(path.join(fs.realpathSync(plugin), 'package.json'))('pngjs')
  const shot = async (name, canvas, pcb) => {
    for (let i = 0; i < 40; i++) {
      await sleep(350)
      const box = canvas && (await canvas.boundingBox())
      const bytes = await page.screenshot({ animations: 'disabled', scale: 'css' })
      let stats
      if (canvas) {
        try {
          assert(box && box.width >= 160 && box.height >= 160)
          const image = PNG.sync.read(bytes)
          const width = Math.floor(box.width) - 60,
            height = Math.floor(box.height) - 12
          const crop = new PNG({ width, height })
          PNG.bitblt(image, crop, Math.ceil(box.x) + 30, Math.ceil(box.y) + 6, width, height, 0, 0)
          stats = ink(crop, pcb)
        } catch (error) {
          if (i === 39) throw error
          continue
        }
      }
      fs.writeFileSync(path.join(dir, name + '.png'), bytes)
      result.screenshots.push(name + '.png')
      return stats
    }
  }
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const text = (name) => page.getByText(name, { exact: true }).first()
  page.setDefaultTimeout(18000)
  await button('打开右侧边栏').waitFor()
  await shot('01-workbench')
  {
    const elements = (...args) =>
      execFileSync(freefall, ['elements', '--app', bundleID, '--mode', 'background', ...args], {
        encoding: 'utf8',
        timeout: 15000,
      })
    let table = ''
    for (let i = 0; i < 5; i++) {
      table = elements()
      if (table.includes('打开右侧边栏')) break
      await sleep(500)
    }
    const match = table.match(/^#(\d+) .*"打开右侧边栏"/m)
    if (!match) throw new Error('Freefall: missing workbench control')
    const action = elements('press #' + match[1])
    assert(/ok\s+press #\d+\s+via=ax-press/.test(action), 'Freefall AX press failed')
    result.freefall = { mode: 'background', action: '打开右侧边栏', via: 'ax-press' }
  }
  await text('工作区文件').click()
  await text('AD-First-1214').click()
  await text('Bluetooth_Sentinel.PrjPcb').waitFor()
  await shot('02-files')
  const files = [
    ['Bluetooth_Sentinel.PrjPcb', 21, '03-project'],
    ['Microcontroller_STM32F101.SchDoc', 1, '05-sheet'],
    ['Bluetooth_Sentinel.PcbDoc', 0, '06-pcb'],
    ['Bluetooth_Sentinel.hqpcbx', 0, '08-hqpcbx'],
  ]
  for (const [file, pages, label] of files) {
    console.log('  Harness · ' + file)
    if (result.documents.length && !(await text(file).isVisible())) await button('显示文件树').click()
    const opened = page.waitForResponse(
      async (r) => {
        if (
          !r.url().endsWith('/hqpcb-lite/preview/open') ||
          r.status() !== 200 ||
          !r.request().postData()?.includes(file)
        )
          return false
        const payload = await r.json().catch(() => null)
        return Boolean(payload?.ok && payload.drawingKey && payload.kind === (pages ? 'sch' : 'pcb'))
      },
      { timeout: 45000 },
    )
    const [response] = await Promise.all([opened, text(file).click()])
    const iframe = page.locator('[data-hqpcb-preview] iframe:visible').last()
    await page.waitForFunction(
      (name) =>
        Array.from(document.querySelectorAll('[data-hqpcb-preview] iframe')).some(
          (el) => el.offsetWidth && el.title === name,
        ),
      file,
    )
    await iframe.waitFor()
    if (await button('隐藏文件树').isVisible()) await button('隐藏文件树').click()
    if (!result.documents.length) await button('全屏').click()
    await page.mouse.move(5, 5)
    const frame = iframe.contentFrame()
    const canvas = frame.locator(pages ? '#board' : '#pcb-canvas')
    await canvas.waitFor()
    const doc = { file, pages, status: response.status() }
    if (pages) {
      const select = frame.locator('#pageSel')
      await select
        .locator('option')
        .nth(pages - 1)
        .waitFor({ state: 'attached' })
      assert.equal(await select.locator('option').count(), pages)
      if (pages === 21) assert.match(await select.locator('option').nth(3).textContent(), /Red_LED6/)
    } else {
      for (const side of ['left', 'right']) {
        const toggle = frame.locator('#btn-drawer-' + side)
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
        assert.equal(
          await toggle.evaluate((el) => getComputedStyle(el).backgroundColor),
          'rgb(229, 231, 235)',
        )
      }
      doc.collapsed = true
    }
    doc.canvas = await shot(label, canvas, !pages)
    if (pages === 21) {
      const select = frame.locator('#pageSel')
      await select.selectOption({ index: 3 })
      assert.equal(await select.inputValue(), '3')
      doc.detail = await shot('04-LED6', canvas, false)
      assert.notEqual(doc.detail.pixels, doc.canvas.pixels)
    } else if (file.endsWith('PcbDoc')) {
      for (const side of ['left', 'right']) {
        const toggle = frame.locator('#btn-drawer-' + side)
        await toggle.click()
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
        await frame.locator('#drawer-' + side).waitFor()
        if (side === 'right') {
          await frame.locator('#pcb-props').getByText('224', { exact: true }).first().waitFor()
          await shot('07-properties', canvas, true)
        }
        await toggle.click()
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
      }
      doc.toggle = true
    }
    result.documents.push(doc)
  }
}
