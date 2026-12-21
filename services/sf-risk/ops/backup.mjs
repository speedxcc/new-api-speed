import {DatabaseSync,backup} from 'node:sqlite'
import {copyFileSync,mkdirSync} from 'node:fs'
import {readPolicy} from '../config.mjs'
const dest=process.argv[2]
if(!/^\/state\/snapshot-[0-9a-f]+$/.test(dest))throw Error('invalid snapshot path')
mkdirSync(dest,{mode:0o700})
const db=new DatabaseSync('/state/events.sqlite',{readOnly:true})
const version=readPolicy().version
try{await backup(db,dest+'/events.sqlite')}finally{db.close()}
const copy=new DatabaseSync(dest+'/events.sqlite',{readOnly:true})
if(copy.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('invalid database')
copy.close()
copyFileSync('/policy/settings.json',dest+'/settings.json')
if(readPolicy(dest+'/settings.json').version!==version)throw Error('retry after policy change')
