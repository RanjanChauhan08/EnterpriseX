from .conftest import make_token


def test_health_is_public(client):
    assert client.get("/health").json() == {"status": "ok"}


def test_service_token_is_required(client):
    assert client.post("/v1/journals/validate", json={"lines": [], "accounts": []}).status_code == 401
    bad = {"Authorization": f"Bearer {make_token(scope='other')}"}
    assert client.post("/v1/journals/validate", json={"lines": [], "accounts": []}, headers=bad).status_code == 403


def test_validate_endpoint(client, auth):
    r = client.post("/v1/journals/validate", headers=auth, json={"lines": [{"account": "1100", "debit": 5}, {"account": "3000", "credit": 5}], "accounts": [{"code": "1100"}, {"code": "3000"}]})
    assert r.json() == {"valid": True, "errors": []}


def test_payload_validation_uses_one_error_shape(client, auth):
    r = client.post("/v1/tax/compute", headers=auth, json={"lines": [], "supplierState": "KA", "placeOfSupply": "29"})
    assert r.status_code == 422 and r.json()["error"]["code"] == "VALIDATION_ERROR"


def test_reports_and_export(client, auth):
    bal = [{"code": "1100", "name": "Bank", "type": "asset", "debit": 10, "credit": 0}, {"code": "3000", "name": "Cap", "type": "equity", "debit": 0, "credit": 10}]
    assert client.post("/v1/reports/balance-sheet", headers=auth, json={"balances": bal}).json()["balanced"]
    out = client.post("/v1/export", headers=auth, json={"format": "json", "lines": [{"number": "JE-1", "date": "2026-01-01", "memo": "m", "account": "1100", "debit": 1, "credit": 0}]}).json()
    assert out["rows"] == 1 and len(out["checksum"]) == 64
