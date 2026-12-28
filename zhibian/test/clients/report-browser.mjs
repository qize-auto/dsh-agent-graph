import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { strict as assert } from 'node:assert'
import path from 'node:path'
const [client, html, base, exe] = process.argv.slice(2)
const { chromium } = createRequire(path.resolve(client, 'package.json'))('playwright-core')
const browser = await chromium.launch({ executablePath: exe, headless: true })
try {
  for (const [width, height] of [
    [1400, 1000],
    [390, 844],
  ]) {
    const page = await browser.newPage({ viewport: { width, height }, locale: 'zh-CN', offline: true })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text())
    })
    await page.goto(pathToFileURL(html).href)
    assert.deepEqual(errors, [])
    assert.equal(await page.locator('nav button').count(), 5)
    await page.screenshot({ path: base + '-' + width + '.png' })
    for (let i = 0; i < 5; i++) {
      await page.locator('nav button').nth(i).click()
      assert.ok(await page.locator('h1').textContent())
      if (i === 1) {
        await page.getByLabel('搜索文件路径').fill('src/data/orders.ts')
        await page.getByText('分析路径', { exact: true }).click()
        assert.ok((await page.locator('.node').count()) >= 7)
        await page.screenshot({ path: base + '-path-' + width + '.png' })
        await page.locator('select').first().selectOption('1')
        assert.ok(await page.locator('.empty').count())
      }
      if (i === 2) {
        await page.getByText('下一页', { exact: true }).click()
        await page.getByRole('searchbox').fill('cache')
        assert.ok((await page.locator('.item').count()) >= 1)
      }
      if (i === 3) assert.equal(await page.locator('.chapters .item').count(), 13)
      if (i === 4) assert.ok((await page.locator('.log').count()) >= 4)
      assert.ok(
        await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth),
        'overflow tab ' + i + ' at ' + width
      )
      assert.deepEqual(errors, [])
    }
    await page.close()
    console.log(JSON.stringify({ width, height, tabs: 5, errors }))
  }
} finally {
  await browser.close()
}
