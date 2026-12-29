import json
import pathlib

from helpers import call, env, sub

if not call("/api/setup")[1]["data"]["status"]:
    pw = env["ADMIN2"]
    s, b = call(
        "/api/setup",
        {
            "username": "labadmin",
            "password": pw,
            "confirmPassword": pw,
            "SelfUseModeEnabled": True,
        },
    )
    print("setup", s, b["success"])
    assert b["success"]
for name, field in [("riskoperator", "OPERATOR"), ("alpha", "ALPHA")]:
    s, b = call("/api/user/register", {"username": name, "password": env[field]})
    assert s == 200 and b["success"]
if not sub("select 1 from pg_roles where rolname='risk_reader'"):
    sub("CREATE ROLE risk_reader LOGIN PASSWORD '" + env["READER"] + "';")
sub(pathlib.Path("events.sql").read_text())
if not sub("select 1 from pg_namespace where nspname='sf_routes'"):
    sub(
        "\\set match_secret "
        + env["BINDING"]
        + "\n\\set origin http://sub2api:8080\n\\set approved_user 1\n"
        + pathlib.Path("routes.sql").read_text()
    )
cfg = json.dumps(
    {
        "enabled": True,
        "mode": "pre_block",
        "all_groups": True,
        "blocked_keywords": ["SF_LAB_DENY_9715"],
        "keyword_blocking_mode": "keyword_only",
        "auto_ban_enabled": False,
        "sample_rate": 100,
    }
)
sub(f"""BEGIN;
UPDATE users SET balance=100 WHERE id=1;
INSERT INTO groups(name,platform) VALUES('sf-openai','openai') ON CONFLICT DO NOTHING;
INSERT INTO settings(key,value) VALUES('risk_control_enabled','true'),('content_moderation_config','{cfg}') ON CONFLICT(key) DO UPDATE SET value=excluded.value;
INSERT INTO api_keys(user_id,key,name,group_id) SELECT 1,'sk-{env["SYNTH1"]}','sf-1',id FROM groups WHERE name='sf-openai' ON CONFLICT DO NOTHING;
INSERT INTO accounts(name,platform,type,credentials) SELECT 'sf-mock','openai','apikey','{{"base_url":"http://mock:8081","api_key":"mock-only"}}' WHERE NOT EXISTS(SELECT 1 FROM accounts WHERE name='sf-mock');
INSERT INTO account_groups(account_id,group_id) SELECT a.id,g.id FROM accounts a,groups g WHERE a.name='sf-mock' AND g.name='sf-openai' ON CONFLICT DO NOTHING;
COMMIT;""")
print("lab keys", sub("select count(*) from api_keys"))
