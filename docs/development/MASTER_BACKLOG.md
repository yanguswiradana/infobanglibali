# Master development backlog
Status: engineering baseline; all tasks NOT STARTED. No estimates before staffing, dependency spikes and agreed launch scope. P0 M00–M14; P1 regional modules after stable launch; P2 advanced features. Each milestone file defines detailed scope and gate. Track task IDs in PRs and progress. Owner = development team unless client/infra approval noted.
| Milestone | Work packages / stable task IDs | Dependencies |
|---|---|---|
| M00 | FND-01 dependency/hosting validation; FND-02 workspace and package boundaries; FND-03 local DB/storage; FND-04 CI/security scans; FND-05 environment, grants and evidence | approved scope/architecture |
| M01 | AUTH-01 invitation/session; AUTH-02 MFA/recovery; AUTH-03 grant registry; AUTH-04 role switch; AUTH-05 scoped authorization/audit | M00 |
| M02 | CMS-01 responsive shell; CMS-02 role navigation/dashboard; CMS-03 assignments shell/notifications UI | M01 |
| M03 | ART-01 model/revisions; ART-02 typed editor; ART-03 autosave/concurrency; ART-04 preview/diff; ART-05 safe renderer/integrity | M01/M02 |
| M04 | WF-01 transitions; WF-02 assignment/review; WF-03 approvals; WF-04 schedule/embargo; WF-05 publish/outbox and minimal freeze gate; WF-06 withdrawal/correction | M03 |
| M05 | MED-01 upload intents/quarantine; MED-02 isolated scan/reencode; MED-03 metadata/rights; MED-04 variants/references; MED-05 library UI | M01/M03 |
| M06 | TAX-01 categories/regions; TAX-02 tags/aliases; TAX-03 merge/redirect; TAX-04 revision classification | M03 |
| M07 | PUB-01 publish projection; PUB-02 layout registry; PUB-03 curation/nav; PUB-04 preview/approval; PUB-05 breaking/rollback/cache | M04/M05/M06 |
| M08 | PORT-01 portal shell/home; PORT-02 article/category/region/author; PORT-03 legal/company; PORT-04 complaint/privacy/correction; PORT-05 mobile/accessibility | M07 |
| M09 | SEO-01 FTS/trgm; SEO-02 search/index UI; SEO-03 canonical/schema/sitemaps; SEO-04 perf/redirects | M06/M08 |
| M10 | ADS-01 advertisers/campaigns; ADS-02 creative/approval; ADS-03 slots/disclosure; ADS-04 aggregate metrics/expiry | M05/M07/M08 |
| M11 | OPS-01 settings/flags; OPS-02 branding; OPS-03 notifications/outbox; OPS-04 analytics; OPS-05 integrations/health; OPS-06 full freeze/maintenance UI and recovery | M01/M07–M10 |
| M12 | INT-01 manifest; INT-02 external monitor; INT-03 audit sink/alert; INT-04 incident recovery drill | M04/M07–M11 |
| M13 | QA-01 E2E regression; QA-02 security verification; QA-03 accessibility/perf/load; QA-04 restore/UAT readiness | M00–M12 |
| M14 | REL-01 client UAT/legal/brand; REL-02 deploy/rollback; REL-03 runbooks/training/ownership; REL-04 launch approval | M13 + client gates |
Foundation guards are not deferred: MFA/RBAC M01, content validation M03, publication integrity M04/M07, secrets/DB separation/CI M00; M12 adds independent detection. M04 defines publication domain transaction and durable freeze/epoch control; M07 integrates complete projection after media/taxonomy; incomplete content must not be publicly enabled before M07. P1: REG-01 destinations, REG-02 calendar, REG-03 UMKM, REG-04 private citizen reports, REG-05 updates, REG-06 encyclopedia, REG-07 multimedia/topic hubs; AI-01 optional editorial suggestions only after policy. P2 reader features and grounded assistant; no marketplace or automated publish. No dates or production permissions implied.