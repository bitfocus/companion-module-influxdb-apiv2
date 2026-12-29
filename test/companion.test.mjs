import { afterEach, describe, expect, test } from 'vitest'
import { assertDefinitionsAreValid, startModule, waitFor } from './companion-host.mjs'
import { fakeInflux } from './fake-influx.mjs'

const cleanups = []
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()()
})

async function start(saved) {
	const t = await startModule(saved)
	cleanups.push(() => t.destroy())
	return t
}

describe('in Companion', () => {
	async function connect(config = {}, upgradeIndex) {
		const { server, state, url } = await fakeInflux()
		cleanups.push(() => server.close())
		state.requiredToken = 'tok'
		const saved = { url, org: 'o', bucket: 'b', flushInterval: 100, ...config }
		const t = await start({ config: saved, secrets: config.token ? {} : { token: 'tok' }, upgradeIndex })
		await waitFor(() => t.status() === 'ok', 'the connection')
		return { state, t }
	}

	test('accepts every default and preset', async () => {
		const { t } = await connect()
		await assertDefinitionsAreValid(t)
	})

	test('a connection and buttons saved by v1 still write', async () => {
		const { state, t } = await connect({ token: 'tok' }, -1)
		expect(t.secrets).toEqual({ token: 'tok' })
		expect(t.config.token).toBeUndefined()
		await t.runSaved('writeInflux', { measurement: 'm', tags: 'room=a', fields: 'x=1' })
		await waitFor(() => state.writes.length === 1, 'the write')
		expect(state.writes[0].body).toMatch(/^m,room=a x=1 \d{19}$/)
	})

	test('a query result goes back to Companion', async () => {
		const { t } = await connect()
		expect(await t.run('runQuery', { query: 'from(bucket: "b")', result: 'count' })).toBe(3)
	})
})

// Run by CI against a real InfluxDB, started with a throwaway token
const { INFLUX_TEST_URL: url, INFLUX_TEST_TOKEN: token } = process.env
describe.runIf(url)('with a real InfluxDB', () => {
	const config = { url, org: 'test-org', bucket: 'test-bucket', flushInterval: 100 }

	test('points of every type can be written and read back', async () => {
		const t = await start({ config, secrets: { token } })
		await waitFor(() => t.status() === 'ok', 'the connection')
		const measurement = `companion_${process.pid}_${Date.now()}`
		await t.run('writeFloatPoint', { measurement, tags: 'room=main hall', field: 'level', value: '21.5' })
		await t.run('writeStringPoint', { measurement, tags: '', field: 'note', value: 'a "quoted", line' })
		await t.run('writeBooleanPoint', { measurement, tags: '', field: 'live', value: 'true' })
		await t.run('writePoint', { measurement, tags: '', fields: 'count=9007199254740993i' })
		await t.runSaved('writeInflux', { measurement, tags: 'room=raw', fields: 'raw=1.5' })
		await t.run('flushBuffer')

		const query = `from(bucket: "test-bucket") |> range(start: -1h) |> filter(fn: (r) => r._measurement == "${measurement}")`
		const field = (name) => t.run('runQuery', { query: `${query} |> filter(fn: (r) => r._field == "${name}")` })
		let level = null
		for (let i = 0; level === null && i < 50; i++) level = await field('level')
		expect(level).toBe(21.5)
		expect(await field('note')).toBe('a "quoted", line')
		expect(await field('live')).toBe(true)
		expect(await field('raw')).toBe(1.5)
		expect(String(await field('count'))).toMatch(/^900719925474099/)
		const row = await t.run('runQuery', { query: `${query} |> filter(fn: (r) => r._field == "level")`, result: 'row' })
		expect(row.room).toBe('main hall')
		expect(t.status()).toBe('ok')
	})

	test('a wrong token or bucket is reported before anything is written', async () => {
		for (const [bad, secrets] of [
			[{}, { token: 'wrong' }],
			[{ bucket: 'missing' }, { token }],
		]) {
			const t = await start({ config: { ...config, ...bad }, secrets })
			await waitFor(() => t.statuses.length > 1 && t.status() !== 'connecting', 'the check')
			expect(t.status()).not.toBe('ok')
		}
	})
})
