from helpers import env, sql

assert (
    sql("select string_agg(username,',' order by id) from users")
    == "labadmin,riskoperator,alpha"
)
sql(f"""BEGIN;
UPDATE users SET role=10 WHERE username='riskoperator';
UPDATE users SET quota=10000000 WHERE username='alpha';
INSERT INTO channels(id,type,status,name,key,base_url,models,"group",created_time,setting,channel_info,other_info,settings)
VALUES(5,1,1,'lab-a','sk-{env["SYNTH1"]}','http://sub2api:8080','gpt-4o','default',extract(epoch from now())::bigint,'{{"sub2api_trace_enabled":true}}','{{}}','{{}}','{{}}') ON CONFLICT DO NOTHING;
INSERT INTO abilities("group",model,channel_id,enabled,priority,weight) VALUES('default','gpt-4o',5,true,1,1) ON CONFLICT DO NOTHING;
INSERT INTO tokens(user_id,key,status,name,unlimited_quota,expired_time,"group") SELECT 3,'{env["TOKEN"][:48]}',1,'labtoken',true,-1,'default' WHERE NOT EXISTS (SELECT 1 FROM tokens WHERE name='labtoken');
COMMIT;""")
