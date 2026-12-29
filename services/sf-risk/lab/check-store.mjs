// Manual, local rollback rehearsal using the reviewed pre-binding store.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {openStore} from '../store.mjs'

const previous='1f0089444a703c66a48eca6a5f32110509121ffd'
const oldSource=execFileSync('git',['--no-replace-objects','cat-file','blob',previous],{cwd:import.meta.dirname})
const root=mkdtempSync(join(tmpdir(),'sf-store-'))
try{
  const oldFile=join(root,'old.mjs')
  writeFileSync(oldFile,oldSource)
  const {openStore:oldStore}=await import(pathToFileURL(oldFile))
  const file=join(root,'synthetic.sqlite')
  const routes={byKey:new Map([[7,{user_id:2,channels:[5,10]}]])}
  const event={api_key_id:7,user_id:2,source:'native',time:100,model:'local'}
  function reopen(open,check){
    const store=open(file)
    try{
      check(store)
      assert.equal(store.one('PRAGMA integrity_check').integrity_check,'ok')
    }finally{store.close()}
  }
  reopen(oldStore,s=>{
    s.enqueue([{...event,trace:'old'}],routes,100)
    s.run("INSERT INTO holds VALUES(3,'old','held')")
  })
  reopen(openStore,s=>{
    assert.equal(s.pending(100)[0].binding_version,null)
    s.enqueue([{...event,trace:'new',proof:{channel:10,version:'synthetic'}}],routes,101)
  })
  reopen(oldStore,s=>{
    assert.equal(s.pending(102).length,2)
    assert.equal(s.one("SELECT route_channels FROM event_routes WHERE trace='new'").route_channels,'[10]')
    s.enqueue([{...event,trace:'rollback'}],routes,102)
  })
  reopen(openStore,s=>{
    const rows=s.pending(103)
    assert.deepEqual(rows.map(r=>[r.trace,r.binding_version]),[['new','synthetic'],['old',null],['rollback',null]])
    assert.equal(s.one('SELECT stage FROM holds WHERE uid=3').stage,'held')
    assert.equal(s.one("SELECT value FROM meta WHERE key='cursor'").value,102)
  })
  console.log('SQLite upgrade, rollback and reopen passed')
}finally{rmSync(root,{recursive:true,force:true})}
