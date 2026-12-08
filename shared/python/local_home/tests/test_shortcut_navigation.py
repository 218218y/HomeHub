from starlette.requests import Request
from local_home.navigation import shortcut_frame_ancestor


def request(query=b'homeShortcut=ac-1', path='/', method='GET', site='same-site', dest='iframe'):
    return Request({'type': 'http', 'scheme': 'http', 'method': method, 'path': path,
                    'query_string': query, 'headers': [(b'sec-fetch-site', site.encode()),
                                                        (b'sec-fetch-dest', dest.encode())],
                    'server': ('127.0.0.1', 38733)})


def test_only_exact_local_hub_may_embed_shortcut(monkeypatch):
    monkeypatch.setenv('HOMEHUB_HOME_PORT', '38888')
    assert shortcut_frame_ancestor(request()) == 'http://127.0.0.1:38888'
    assert shortcut_frame_ancestor(request(query=b'homeShortcut=a%3Ab')) == 'http://127.0.0.1:38888'
    for denied in [request(query=b''), request(query=b'homeShortcut=a&homeShortcut=b'),
                   request(query=b'homeShortcut=../api'), request(path='/api/devices'),
                   request(method='POST'), request(site='cross-site'), request(dest='document')]:
        assert shortcut_frame_ancestor(denied) == "'none'"


def test_invalid_hub_port_never_injected_into_csp(monkeypatch):
    for port in ['0', '99999', "1; frame-ancestors *", '123456789012345678901234567890']:
        monkeypatch.setenv('HOMEHUB_HOME_PORT', port)
        assert shortcut_frame_ancestor(request()) == 'http://127.0.0.1:38732'
