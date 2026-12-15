# Permissions, isolation and remote sessions

- Inspect `/permissions` for approval settings and isolation. `/permission strict` selects strict approval behavior. Review each pending tool request before using `/approve <approvalId>` or `/deny <approvalId>`. Never relax permissions to work around a denial.
- Inspect `/sandbox` for sandbox and container status. Check the selected Mode's sandbox settings, the reported engine, image availability, workspace mounts and resource limits. Do not copy host credentials into containers.
- For collaboration the owner runs `saturn serve` and can create a short-lived read-only invitation with `saturn access invite --name Ada --role observer --ttl 15m`. Share invitations privately outside chat.
- On the client use `saturn access login --remote https://saturn.example.org:4096 --as lab` with the actual trusted endpoint, then `saturn --remote lab`. Enter the invitation at the prompt.
- For denied access check the role, device status, session grants and the target Mode's remote_write policy with the owner. An observer cannot edit. Do not publish credentials or issue invitations on the user's behalf without authorization.
