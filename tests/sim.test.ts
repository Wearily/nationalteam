import { describe, expect, it } from 'vitest'
import { makeKoFixtures, roundName, roundRobin, table } from '../src/sim/comps/engine'
import { Rng } from '../src/sim/core/rng'
import { Game } from '../src/sim/game'
import { applyRanking } from '../src/sim/intl/ranking'
import { MatchSim } from '../src/sim/match/engine'
import { generateAttrs, overallAt, POS_LIST } from '../src/sim/ratings/attributes'
import type { Fixture } from '../src/sim/world/types'
import { synthTeam } from '../tools/calibrate'
import { engineLine, quickLine } from '../tools/parity'
import { shotShare } from '../tools/shotshare'
import { synthRaw } from '../tools/synthRaw'

const fx = (home: string, away: string, hg: number, ag: number): Fixture => ({ id: 0, day: 0, compId: 0, stage: 0, home, away, played: true, hg, ag })

describe('competition engine', () => {
  it('round robin: everyone meets once per leg, nobody plays twice in a round', () => {
    for (const n of [4, 5, 16, 18]) {
      const rounds = roundRobin(n, 2)
      const seen = new Map<string, number>()
      for (const r of rounds) {
        const busy = new Set<number>()
        for (const [a, b] of r) { expect(busy.has(a) || busy.has(b)).toBe(false); busy.add(a); busy.add(b); seen.set(`${a}-${b}`, (seen.get(`${a}-${b}`) ?? 0) + 1) }
      }
      expect(seen.size).toBe(n * (n - 1))
      expect([...seen.values()].every((v) => v === 1)).toBe(true)
    }
  })
  it('head-to-head tiebreak outranks overall goal difference', () => {
    const t = ['A', 'B', 'C', 'D']
    const games = [fx('A', 'B', 0, 1), fx('A', 'C', 5, 0), fx('A', 'D', 5, 0), fx('B', 'C', 1, 0), fx('B', 'D', 0, 1), fx('C', 'D', 0, 0)]
    // A and B both have 6 points; A has the better goal difference, B won the meeting
    expect(table(t, games, 'gd')[0].team).toBe('A')
    expect(table(t, games, 'h2h')[0].team).toBe('B')
  })
})

describe('FIFA ranking formula', () => {
  it('matches the published worked example shape: equal teams, qualifier win = +12.5', () => {
    const w = { nations: { AAA: { points: 1500 }, BBB: { points: 1500 } } } as never
    applyRanking(w, fx('n:AAA:senior', 'n:BBB:senior', 2, 0), 25, false)
    expect((w as { nations: Record<string, { points: number }> }).nations.AAA.points).toBeCloseTo(1512.5)
    expect((w as { nations: Record<string, { points: number }> }).nations.BBB.points).toBeCloseTo(1487.5)
  })
  it('knockout losers do not lose points', () => {
    const w = { nations: { AAA: { points: 1600 }, BBB: { points: 1400 } } } as never
    applyRanking(w, fx('n:AAA:senior', 'n:BBB:senior', 0, 1), 50, true)
    expect((w as { nations: Record<string, { points: number }> }).nations.AAA.points).toBe(1600)
  })
})

describe('ratings', () => {
  it('generated attributes hit the requested overall', () => {
    const rng = new Rng(3)
    for (const pos of POS_LIST) for (const target of [48, 63, 77, 88]) expect(overallAt(generateAttrs(rng, pos, target, 25), pos)).toBe(target)
  })
})

describe('match engine', () => {
  it('is deterministic for a seed and produces consistent totals', () => {
    const play = () => {
      const rng = new Rng(11)
      const m = new MatchSim(synthTeam(rng, 'H', 74), synthTeam(rng, 'A', 70, '4-2-3-1', 100), { seed: 99, neutral: true, knockout: true, subs: 5, importance: 1, record: true }).run()
      return m
    }
    const a = play()
    const b = play()
    expect(a.score).toEqual(b.score)
    expect(a.events.length).toBe(b.events.length)
    for (const t of [0, 1] as const) {
      expect(a.shots.filter((s) => s.team === t).length).toBe(a.ts[t].shots)
      expect(a.shots.filter((s) => s.team === t && s.out === 'goal').length).toBe(a.score[t])
      expect(a.ps[t].reduce((x, p) => x + p.goals, 0)).toBe(a.score[t])
    }
    expect(a.done).toBe(true)
    expect(a.score[0] !== a.score[1] || !!a.pens).toBe(true)
  })
})

describe('match engine balance', () => {
  it('spreads shots and goals around the team instead of funnelling them to the striker', () => {
    const r = shotShare(0, 150)
    expect(r.stShots).toBeGreaterThan(0.2)
    expect(r.stShots).toBeLessThan(0.45)
    expect(r.stGoals).toBeLessThan(0.52)
    expect(r.hat).toBeLessThan(0.08)
    expect(r.five).toBeLessThan(0.02)
    expect(r.matchGoals).toBeGreaterThan(2.1)
    expect(r.matchGoals).toBeLessThan(3.2)
  }, 60_000)
})

describe('live match lineup', () => {
  it('keeps eleven different players on the pitch when the user changes things after the coach has made substitutions', () => {
    const g = Game.create(synthRaw(), 21, 'T', {}, null)
    for (const t of Object.values(g.w.teams)) t.control = 'auto'
    g.w.teams.senior.control = 'manual'
    let r = g.advance(400)
    while (r.stop !== 'match') {
      if (r.stop === 'squad') g.announceSquad('senior', g.suggestSquad('senior', g.w.camps.find((c) => c.id === r.campId)!.size), false)
      r = g.advance(400)
    }
    const f = g.w.fixtures.find((x) => x.id === r.fixtureId)!
    const side = f.home.startsWith('n:IRN') ? 0 : 1
    let ch = g.liveStart(f.id)
    if (typeof ch === 'string') throw new Error(ch)
    g.liveCoach(true)
    while (!ch.snap.done && ch.snap.subsLeft[side] > 2) ch = g.liveStep(50)
    g.liveCoach(false)
    // the screen sends back the lineup it was given, with two players swapped and a new shape
    const tac = { ...ch.snap.tactics[side], lineup: [...ch.snap.tactics[side].lineup], formation: '4-4-2' }
    ;[tac.lineup[2], tac.lineup[7]] = [tac.lineup[7], tac.lineup[2]]
    g.liveTactic(tac)
    ch = g.liveStep(10)
    const reds = ch.snap.players[side].filter((p) => p.red).length
    const on = ch.snap.on[side].filter((i) => i >= 0)
    expect(new Set(on).size).toBe(on.length)
    expect(on.length).toBeGreaterThanOrEqual(10 - reds)
    const rid = g.liveFinish()
    const rep = g.w.reports.find((x) => x.id === rid)!
    // the rest of the match was skipped with the user in charge: the coach still used his bench
    expect(rep.players[side].filter((p) => p.subOn).length).toBeGreaterThanOrEqual(3)
    expect(new Set(rep.lineups[side]).size).toBe(11)
    for (const id of rep.lineups[side]) expect(rep.players[side].some((p) => p.id === id && p.played && !p.subOn)).toBe(true)
  })
})

describe('match parity', () => {
  const pair = (seed: number) => { const r = new Rng(seed); return [synthTeam(r, 'H', 72, '4-3-3', 0), synthTeam(r, 'A', 71, '4-2-3-1', 100)] as const }
  const opts = (record: boolean) => ({ seed: 77, neutral: false, knockout: false, subs: 5, importance: 0.6, record })
  it('gives the same match whether it is run in one go, stepped, or recorded for the viewer', () => {
    const [h1, a1] = pair(3); const one = new MatchSim(h1, a1, opts(false)).run()
    const [h2, a2] = pair(3); const two = new MatchSim(h2, a2, opts(true)); while (!two.done) for (let k = 0; k < 13 && !two.done; k++) two.step()
    expect(two.score).toEqual(one.score)
    expect(two.events.map((e) => `${e.min}${e.type}${e.p}`)).toEqual(one.events.map((e) => `${e.min}${e.type}${e.p}`))
  })
  it('quick results match the full engine for the same match-up', () => {
    for (const gap of [0, 12]) {
      const e = engineLine(gap, false, 220), q = quickLine(gap, false, 20000)
      expect(Math.abs(e.gf - q.gf), `home goals at gap ${gap}`).toBeLessThan(0.3)
      expect(Math.abs(e.ga - q.ga), `away goals at gap ${gap}`).toBeLessThan(0.25)
      expect(Math.abs(e.w - q.w), `home win rate at gap ${gap}`).toBeLessThan(0.09)
    }
    // home advantage exists and is the same size in both
    const even = engineLine(0, false, 220)
    expect(even.gf).toBeGreaterThan(even.ga)
    expect(even.w).toBeGreaterThan(even.l)
  }, 90_000)
})

describe('third-place play-off', () => {
  it('sends beaten semi-finalists to a third-place match, not the final, and names it correctly', () => {
    const g = Game.create(synthRaw(), 3, 'T', {}, null)
    const w = g.w
    const d = w.day + 5
    const teams = ['n:IRN:senior', 'n:JPN:senior', 'n:KOR:senior', 'n:AUS:senior']
    const comp = { id: w.comps.length, key: 'test-cup:2027', name: 'Test Cup', short: 'Test Cup', scope: 'nat' as const, level: 'senior' as const, season: 2027, weight: 0,
      stages: [{ type: 'ko' as const, name: 'Semi-finals', legs: 1 as const, days: [d], neutral: true, teams, fixturesMade: false }, { type: 'ko' as const, name: 'Final', legs: 1 as const, days: [d + 4], neutral: true, teams: [], fixturesMade: false, thirdPlace: d + 3 }],
      cur: 0, done: false, squadSize: 23, subs: 5 }
    w.comps.push(comp)
    makeKoFixtures(w, comp, 0)
    const semis = w.fixtures.filter((f) => f.compId === comp.id)
    for (const f of semis) { f.played = true; const iranHome = f.home === teams[0]; f.hg = iranHome ? 0 : 2; f.ag = iranHome ? 2 : 1 }
    const before = w.inbox.length
    ;(g as unknown as { afterFixture: (f: Fixture) => void }).afterFixture(semis[semis.length - 1])
    const later = w.fixtures.filter((f) => f.compId === comp.id && !f.played)
    const iran = later.find((f) => f.home === teams[0] || f.away === teams[0])!
    const final = later.find((f) => f.slot !== 99)!
    expect(iran.slot).toBe(99)
    expect(roundName(comp, iran)).toBe('Third-place play-off')
    expect(roundName(comp, final)).toBe('Final')
    expect([final.home, final.away]).not.toContain(teams[0])
    expect(w.inbox.slice(before).some((m) => /third-place play-off/i.test(m.body))).toBe(true)
  })
})

describe('match left half-played', () => {
  it('is picked up where it was, not restarted, and blocks the calendar until finished', () => {
    const g = Game.create(synthRaw(), 21, 'T', {}, null)
    for (const t of Object.values(g.w.teams)) t.control = 'auto'
    g.w.teams.senior.control = 'manual'
    let r = g.advance(400)
    while (r.stop !== 'match') {
      if (r.stop === 'squad') g.announceSquad('senior', g.suggestSquad('senior', g.w.camps.find((c) => c.id === r.campId)!.size), false)
      r = g.advance(400)
    }
    const id = r.fixtureId!
    let c = g.liveStart(id)
    if (typeof c === 'string') throw new Error(c)
    for (let i = 0; i < 20; i++) c = g.liveStep(40)
    const before = g.liveStep(0).snap
    expect(g.liveStart(id)).toBe('That match is already in progress.')
    const back = g.liveResume(id)!
    expect(back.chunk.snap.score).toEqual(before.score)
    expect(back.chunk.snap.min).toBe(before.min)
    expect(back.chunk.frames.length).toBeGreaterThan(10)
    expect(g.liveResume(id + 9999)).toBeNull()
    // the calendar will not move on while the match is unfinished
    expect(g.advance(5).stop).toBe('match')
    g.liveFinish()
    expect(g.liveResume(id)).toBeNull()
  })
})

describe('substitutions', () => {
  it('allows five changes, and a sixth only once extra time has begun', () => {
    const r = new Rng(4)
    let et = 0, regular = 0
    for (let i = 0; i < 150; i++) {
      const h = synthTeam(r, 'H', 72, '4-3-3', 0), a = synthTeam(r, 'A', 72, '4-2-3-1', 100)
      const m = new MatchSim(h, a, { seed: r.int(1, 1e9), neutral: true, knockout: true, subs: 5, importance: 1, record: false }).run()
      const used = Math.max(m.ps[0].filter((p) => p.subOn).length, m.ps[1].filter((p) => p.subOn).length)
      if (m.events.some((e) => /extra time/i.test(e.text))) { et++; expect(used).toBeLessThanOrEqual(6) } else { regular++; expect(used).toBeLessThanOrEqual(5) }
    }
    expect(et).toBeGreaterThan(0)
    expect(regular).toBeGreaterThan(0)
  }, 60_000)
})

describe('career', () => {
  it('runs 500 days headless, completes the Asian Cup, and survives a save round-trip', () => {
    const g = Game.create(synthRaw(), 42, 'Test')
    for (const t of Object.values(g.w.teams)) t.control = 'auto'
    let n = 0
    while (n < 500) n += g.advance(500 - n).days || 1
    const ac = g.w.comps.find((c) => c.key.startsWith('afc-asian-cup'))!
    expect(ac.done).toBe(true)
    expect(ac.winner).toBeTruthy()
    // 500 days in it is April 2028; the 2028 calendar was drawn back in July 2027, never left empty
    expect(g.w.plannedThrough).toBe(2028)
    expect(g.w.fixtures.some((f) => !f.played && (f.home === 'n:IRN:senior' || f.away === 'n:IRN:senior'))).toBe(true)
    // the Asian age-group cups feed the world tournaments
    for (const key of ['fifa-u20:2027', 'fifa-u17:2027']) {
      const c = g.w.comps.find((x) => x.key === key)!
      expect(c, key).toBeTruthy()
      expect(c.done, key).toBe(true)
      expect(c.winner, key).toBeTruthy()
    }
    const copy = new Game(JSON.parse(JSON.stringify(g.w)))
    expect(copy.advance(30).days).toBeGreaterThan(0)
  }, 60000)
})
