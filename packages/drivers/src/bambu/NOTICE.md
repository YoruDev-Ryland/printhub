# Notice

The JSON files in `test/fixtures/bambu/` derive from `MOCK-H2C.json` and `MOCK-P2S.json` in
[greghesp/ha-bambulab](https://github.com/greghesp/ha-bambulab)
(`custom_components/bambu_lab/pybambu/mock_data/`), fetched at commit
`9c3678856f253b4612db2b741ac88e52f9b3be38`. That project is MIT licensed:

    MIT License. Copyright (c) greghesp and the ha-bambulab contributors.
    Permission is hereby granted, free of charge, to any person obtaining a copy of this software
    and associated documentation files, to deal in the software without restriction, including
    without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
    and/or sell copies, subject to the above notice and this permission notice being included in
    all copies or substantial portions. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.

Changes: each mock's `pushall` and `get_version` parts are split into separate files (`*-pushall.json`
holds `{"print": …}`, `*-get-version.json` holds `{"info": …}`); serials, `sn`, `tag_uid`, `tray_uuid`,
`model_id`, cloud task/job ids and the job name are replaced with fakes (`31B00000000001` for the H2C,
`22E00000000001` for the P2S, `REDACTED`, zeros). `h2c-pushall.json` additionally gets a hand-written
second AMS unit (id `1`, copied from the P2S unit) so merge tests can address a second unit.

## HMS error texts

`hms-en.json` is derived from `custom_components/bambu_lab/pybambu/hms_error_text/hms_en.json.gz` in
[greghesp/ha-bambulab](https://github.com/greghesp/ha-bambulab) at commit
`9c3678856f253b4612db2b741ac88e52f9b3be38` (MIT licensed, notice above). The texts themselves originate from
Bambu Lab. Changes: only the generic texts and the `P2S` variants are kept (the P2S variants are stored under its
serial prefix `22E`; the table has no H2C variants, so the H2C, serial prefix `31B`, uses the generic texts),
in a compact `{device_hms, device_error}` layout where an entry is either one string or `{ "": generic, "22E": … }`.

## CA certificates

`certs.ts` embeds `bambu.cert`, `bambu_h2c_251122.cert`, `bambu_p2s_250626.cert`, `bambu_h3c_260116.cert` and
`bambu_x2c_260425.cert` from `custom_components/bambu_lab/pybambu/certs/` in
[greghesp/ha-bambulab](https://github.com/greghesp/ha-bambulab) at commit
`9c3678856f253b4612db2b741ac88e52f9b3be38` (MIT licensed, notice above). The certificates themselves are Bambu Lab's
public CA certificates. Changes: the PEM blocks are copied unmodified into TypeScript string constants.
