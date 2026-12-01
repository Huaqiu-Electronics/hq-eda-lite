# hqpcb-lite Python client

由 `scripts/sync.sh`（或 `node scripts/gen-python-client.js`）根据 OpenAPI 生成。

```python
import sys
sys.path.insert(0, 'client/python')
from hqpcb_lite import HqpcbLiteClient, SAMPLE_BOARD, SAMPLE_SCH

c = HqpcbLiteClient('http://127.0.0.1:PORT')
print(c.get_health())
s = c.create_session_sample()
sid = s['session']['id']
scene = c.get_scene(session=sid, raw=True)

sch = c.create_session_sample_sch()
sch_scene = c.get_sch_scene(session=sch['session']['id'])
```
