import assert from 'node:assert/strict'
import test from 'node:test'
import { publicObservations } from '../services/panelHealth.js'

test('服务巡检只透露范围内布尔值，缺少或过期的采样不能判定正常',()=>{
  const now=Date.now()
  const raw={checkedAt:now,direct:{checkedAt:now,status:'direct'},applicationProxy:{checkedAt:now,status:'observed',byService:{other:3}},
    targets:{'cmcc-main-tunnel-backup':{observation:{origin:200,edge:502,connections:3}}}}
  const result=publicObservations(raw,now)
  assert.equal(result.origin,true)
  assert.equal(result.edge,false)
  assert.equal(result.localProxy,false)
  assert.equal(JSON.stringify(result).includes('other'),false)
  assert.equal(publicObservations(raw,now+21*60000).direct,null)
  assert.equal(publicObservations(null,now).origin,null)
})
