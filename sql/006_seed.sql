-- 006_seed.sql — minimal seed data (tenant 'default', user 'system', workspace 'default-ws', main agent)
INSERT INTO tenants (id, name)
VALUES ('default', 'Default Tenant')
ON CONFLICT (id) DO NOTHING;

INSERT INTO users (id, tenant_id, email, display_name, is_admin)
VALUES ('system', 'default', NULL, 'System', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO workspaces (id, tenant_id, name, owner_id)
VALUES ('default-ws', 'default', 'Default Workspace', 'system')
ON CONFLICT (id) DO NOTHING;

INSERT INTO workspace_members (workspace_id, user_id, role)
VALUES ('default-ws', 'system', 'owner')
ON CONFLICT DO NOTHING;

INSERT INTO agents (id, workspace_id, name, is_main)
VALUES ('main', 'default-ws', 'Main Agent', true)
ON CONFLICT DO NOTHING;
