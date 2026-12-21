from __future__ import annotations

import hashlib
import json
import os
import stat as stat_module
import threading
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, Body, Depends, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import delete, func, select, text
from sqlalchemy.exc import IntegrityError, OperationalError, SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from ..config import get_settings
from ..database import SessionLocal, get_db
from ..services.financial_writes import begin_immediate as _begin_immediate, is_sqlite_busy as _is_sqlite_busy
from ..models import (
    Attachment,
    AuditEvent,
    BalanceSnapshot,
    Client,
    ExportRecord,
    FC,
    FeePlan,
    Platform,
    SettlementAccountLine,
    StatementImport,
    SubAccount,
)
from ..money import money_string, to_cents
from ..schemas import StatementConfirmRequest, StatementDeleteRequest, StatementProfileConfirmation
from ..services.codex_app_server import (
    AI_PARSER_VERSION,
    FIXED_AI_MODEL,
    CodexIntegrationError,
    build_ai_review_result,
    is_retired_holding_field,
    get_codex_app_server,
)
from ..services.entity_ids import EntityIdAllocationError, allocate_entity_id
from ..services.evidence_integrity import evidence_file_response
from ..services.client_identity import normalized_client_name
from ..services.statement_parser import DOCUMENT_TYPE_LABELS, OCR_PARSER_VERSION, parse_empf_statement
from ..services.statement_delete_recovery import (
    reconcile_statement_delete_commit_outcome,
    reconcile_statement_delete_without_source_commit_outcome,
)
from ..services.storage import detect_statement_format, is_within, sha256_file, store_bytes
from .ai_assistant import raise_ai_http_error, require_financial_system_request


router = APIRouter(prefix="/api/statement-imports", tags=["statement-imports"])
profile_router = APIRouter(prefix="/api/accounts", tags=["master-data"])
MAX_UPLOAD_BYTES = 25 * 1024 * 1024
_STATEMENT_RECOGNITION_LOCK = threading.Lock()
_UPLOAD_PENDING_FORMAT = "financial-fee-system-statement-upload-pending-v1"


def _statement_dict(item: StatementImport) -> dict:
    return {
        "id": item.id,
        "original_name": item.original_name,
        "mime_type": item.mime_type,
        "parser_name": item.parser_name,
        "parser_version": item.parser_version,
        "status": item.status,
        "extracted": item.extracted_json or {},
        "reviewed": item.reviewed_json,
        "revision_log": item.revision_log_json or [],
        "confidence": item.confidence_json or {},
        "warnings": item.warnings_json or [],
        "ai_recognition": item.ai_recognition_json,
        "ai_status": item.ai_status,
        "ai_model": item.ai_model,
        "ai_recognized_at": item.ai_recognized_at.isoformat() if item.ai_recognized_at else None,
        "duplicate_of_id": item.duplicate_of_id,
        "confirmed_account_id": item.confirmed_account_id,
        "confirmed_snapshot_id": item.confirmed_snapshot_id,
        "created_at": item.created_at.isoformat(),
    }


def _require_statement(db: Session, import_id: int) -> StatementImport:
    item = db.get(StatementImport, import_id)
    if item is None:
        raise HTTPException(status_code=404, detail="导入记录不存在")
    return item


def _next_entity_id(db: Session, model: type) -> int:
    try:
        return allocate_entity_id(db, model)
    except EntityIdAllocationError as exc:
        db.rollback()
        raise HTTPException(
            status_code=500,
            detail="系统ID序号记录异常，已停止新增，请联系管理员检查数据库",
        ) from exc


def _upload_target_preflight(directory: Path, *, data: bytes, suffix: str) -> tuple[Path, str, bool]:
    digest = hashlib.sha256(data).hexdigest()
    target = directory / f"{digest}{suffix}"
    try:
        root_stat = directory.lstat()
        if (
            not stat_module.S_ISDIR(root_stat.st_mode)
            or directory.is_symlink()
            or directory.is_junction()
        ):
            raise OSError("账单目录不是非链接普通目录")
        try:
            target_stat = target.lstat()
        except FileNotFoundError:
            target_stat = None
        if target_stat is not None:
            if not stat_module.S_ISREG(target_stat.st_mode):
                raise OSError("目标账单原件不是普通文件")
            if sha256_file(target).casefold() != digest:
                raise OSError("目标账单原件内容与文件名哈希不一致")
    except OSError as exc:
        raise HTTPException(status_code=409, detail="账单原件目录或目标路径不安全") from exc
    return target, digest, target_stat is None


def _require_trusted_upload_source(
    stored_path: Path,
    *,
    expected_path: Path,
    expected_sha256: str,
) -> None:
    try:
        if (
            stored_path != expected_path
            or not stat_module.S_ISREG(stored_path.lstat().st_mode)
            or sha256_file(stored_path).casefold() != expected_sha256.casefold()
        ):
            raise RuntimeError("账单原件落盘结果无法安全验证")
    except OSError as exc:
        raise RuntimeError("账单原件落盘结果无法安全验证") from exc


def _create_upload_pending_marker(target: Path, *, sha256: str) -> Path:
    marker = target.with_name(f".{target.name}.{uuid4().hex}.upload-pending")
    payload = {
        "format": _UPLOAD_PENDING_FORMAT,
        "original_name": target.name,
        "sha256": sha256,
    }
    try:
        with marker.open("x", encoding="utf-8", newline="\n") as stream:
            json.dump(payload, stream, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
            stream.flush()
            os.fsync(stream.fileno())
    except OSError as exc:
        raise HTTPException(status_code=409, detail="无法建立账单上传安全对账标记") from exc
    return marker


def _remove_upload_pending_marker(marker: Path | None) -> bool:
    if marker is None:
        return True
    try:
        marker.unlink()
        return True
    except FileNotFoundError:
        return True
    except OSError:
        return False


def _statement_source_reference_ids(db: Session, path: Path) -> list[int]:
    reference_ids: list[int] = []
    for statement_id, stored_path in db.execute(
        select(StatementImport.id, StatementImport.stored_path)
    ).all():
        other_path = Path(stored_path)
        if stored_path == str(path):
            reference_ids.append(int(statement_id))
            continue
        try:
            other_path.lstat()
        except FileNotFoundError:
            continue
        except OSError as exc:
            raise RuntimeError(
                f"无法检查账单记录 #{statement_id} 的原件路径"
            ) from exc
        try:
            if path.samefile(other_path):
                reference_ids.append(int(statement_id))
        except OSError as exc:
            raise RuntimeError(
                f"无法比较账单记录 #{statement_id} 的原件路径"
            ) from exc
    return reference_ids


def _duplicate_source_is_trusted(
    duplicate: StatementImport,
    *,
    expected_path: Path,
    expected_sha256: str,
    created_by_request: bool,
) -> bool:
    """Require a duplicate row's pre-existing source to be independently valid."""

    statement_root = get_settings().data_root / "statement_imports"
    try:
        if not isinstance(duplicate.stored_path, str) or not duplicate.stored_path:
            return False
        if not isinstance(duplicate.sha256, str) or not duplicate.sha256:
            return False
        source_path = Path(duplicate.stored_path)
        root_stat = statement_root.lstat()
        if (
            not stat_module.S_ISDIR(root_stat.st_mode)
            or statement_root.is_symlink()
            or statement_root.is_junction()
            or not is_within(source_path, statement_root)
        ):
            return False
        resolved_root = statement_root.resolve(strict=True)
        resolved_parent = source_path.parent.resolve(strict=True)
        if os.path.normcase(str(resolved_parent)) != os.path.normcase(str(resolved_root)):
            return False
        source_stat = source_path.lstat()
        if not stat_module.S_ISREG(source_stat.st_mode):
            return False
        if duplicate.sha256.casefold() != expected_sha256.casefold():
            return False
        if sha256_file(source_path).casefold() != expected_sha256.casefold():
            return False
        if created_by_request:
            # If this request created the canonical path, that file did not
            # exist at preflight and therefore cannot serve as proof that an
            # older duplicate row still had an intact source beforehand.
            if source_path == expected_path or source_path.samefile(expected_path):
                return False
    except (FileNotFoundError, OSError, RuntimeError, ValueError):
        return False
    return True


def _cleanup_new_upload_source(*, path: Path, expected_sha256: str, created: bool) -> None:
    if not created:
        return
    with SessionLocal() as check_db:
        try:
            check_db.execute(text("BEGIN IMMEDIATE"))
            if _statement_source_reference_ids(check_db, path):
                check_db.commit()
                return
            try:
                source_stat = path.lstat()
            except FileNotFoundError:
                check_db.commit()
                return
            if (
                not stat_module.S_ISREG(source_stat.st_mode)
                or sha256_file(path).casefold() != expected_sha256.casefold()
            ):
                raise RuntimeError("上传失败后的新原件无法证明仍为本请求内容")
            path.unlink()
            check_db.commit()
        except Exception:
            try:
                check_db.rollback()
            except Exception:
                pass
            raise


def _reconcile_statement_upload_commit_outcome(
    *, import_id: int, stored_path: Path, expected_sha256: str
) -> dict | None:
    """Return the committed row after an uncertain commit, or ``None`` if absent."""

    with SessionLocal() as check_db:
        try:
            check_db.execute(text("BEGIN IMMEDIATE"))
            try:
                source_stat = stored_path.lstat()
            except FileNotFoundError as exc:
                raise RuntimeError("上传提交结果不确定且原件不存在") from exc
            if (
                not stat_module.S_ISREG(source_stat.st_mode)
                or sha256_file(stored_path).casefold() != expected_sha256.casefold()
            ):
                raise RuntimeError("上传提交结果不确定且原件完整性异常")

            row_by_id = check_db.get(StatementImport, import_id)
            reference_ids = _statement_source_reference_ids(check_db, stored_path)
            if row_by_id is None:
                if reference_ids:
                    raise RuntimeError("上传提交结果不确定且原件已被其他记录引用")
                check_db.commit()
                return None
            if (
                len(reference_ids) != 1
                or reference_ids[0] != row_by_id.id
                or row_by_id.stored_path != str(stored_path)
                or row_by_id.sha256.casefold() != expected_sha256.casefold()
            ):
                raise RuntimeError("上传提交结果不确定且数据库关系冲突")
            result = {**_statement_dict(row_by_id), "duplicate": False}
            check_db.commit()
            return result
        except Exception:
            try:
                check_db.rollback()
            except Exception:
                pass
            raise


def _delete_conflict(db: Session, detail: str) -> None:
    db.rollback()
    raise HTTPException(status_code=409, detail=detail)


def _normalized_entity_type(model):
    return func.replace(
        func.replace(func.upper(func.trim(model.entity_type)), "-", "_"),
        " ",
        "_",
    )


def _statement_delete_logical_references(
    db: Session,
    *,
    import_id: int,
    snapshot_id: int,
) -> list[str]:
    references: list[str] = []
    for label, model in (("附件记录", Attachment), ("导出记录", ExportRecord)):
        normalized_type = _normalized_entity_type(model)
        has_reference = any(
            db.scalar(
                select(model.id)
                .where(
                    normalized_type == entity_type,
                    model.entity_id == entity_id,
                )
                .limit(1)
            )
            is not None
            for entity_type, entity_id in (
                ("SNAPSHOT", snapshot_id),
                ("STATEMENT_IMPORT", import_id),
            )
        )
        if has_reference:
            references.append(label)
    return references


def _checked_statement_source(
    db: Session,
    *,
    item: StatementImport,
    require_integrity: bool,
    operation: str = "删除",
) -> tuple[Path | None, str | None]:
    source_path = Path(item.stored_path)
    statement_root = get_settings().data_root / "statement_imports"
    try:
        root_stat = statement_root.lstat()
        if (
            not stat_module.S_ISDIR(root_stat.st_mode)
            or statement_root.is_symlink()
            or statement_root.is_junction()
        ):
            _delete_conflict(db, f"账单原件根路径不是非链接普通目录，已停止{operation}")
        if not is_within(source_path, statement_root):
            _delete_conflict(db, f"导入原件路径不安全，已停止{operation}")
        resolved_root = statement_root.resolve(strict=True)
        resolved_parent = source_path.parent.resolve(strict=True)
        if os.path.normcase(str(resolved_parent)) != os.path.normcase(str(resolved_root)):
            _delete_conflict(db, f"导入原件不在账单目录顶层，已停止{operation}")
        try:
            source_stat = source_path.lstat()
        except FileNotFoundError:
            source_stat = None
        exists = source_stat is not None
        if exists and not stat_module.S_ISREG(source_stat.st_mode):
            _delete_conflict(db, f"导入原件路径不是普通文件，已停止{operation}")
        actual_sha256 = sha256_file(source_path) if exists else None
        if exists and actual_sha256.casefold() != item.sha256.casefold():
            _delete_conflict(db, f"导入原件SHA-256不一致（与数据库记录不符），已停止{operation}")
        if require_integrity:
            if source_stat is None:
                _delete_conflict(db, f"导入原件不存在，已停止{operation}")
            else:
                if source_stat.st_size <= 0:
                    _delete_conflict(db, f"导入原件为空，已停止{operation}")
    except (OSError, RuntimeError) as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail=f"导入原件无法安全检查，已停止{operation}") from exc
    return (source_path if exists else None, actual_sha256)

def _confirmed_snapshot_audit_summary(
    db: Session,
    *,
    snapshot: BalanceSnapshot,
) -> dict:
    holdings = snapshot.holdings_json if snapshot.holdings_json is not None else []
    if not isinstance(holdings, list):
        _delete_conflict(db, "已确认历史结余的持仓结构异常，已停止删除")
    try:
        canonical_holdings = json.dumps(
            holdings,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="已确认历史结余的持仓摘要无法安全生成，已停止删除",
        ) from exc
    return {
        "snapshot_as_of_date": snapshot.as_of_date.isoformat(),
        "total_balance_cents": snapshot.total_balance_cents,
        "currency": snapshot.currency,
        "eligible_for_closing": snapshot.eligible_for_closing,
        "holdings_count": len(holdings),
        "holdings_json_sha256": hashlib.sha256(canonical_holdings).hexdigest(),
    }


def _pending_source_path(source_path: Path | None) -> Path | None:
    if source_path is None:
        return None
    return source_path.with_name(
        f".{source_path.name}.{uuid4().hex}.delete-pending"
    )


def _stage_source_file(source_path: Path | None, staged_path: Path | None) -> None:
    if source_path is None or staged_path is None:
        return
    source_path.replace(staged_path)


def _path_exists_strict(path: Path) -> bool:
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def _validate_staged_source(
    *,
    source_path: Path | None,
    staged_path: Path | None,
    expected_sha256: str | None,
) -> None:
    if source_path is None or staged_path is None:
        return
    staged_stat = staged_path.lstat()
    if not stat_module.S_ISREG(staged_stat.st_mode):
        raise OSError("暂存原件不是普通文件")
    if _path_exists_strict(source_path):
        raise OSError("原路径在暂存后出现冲突")
    if expected_sha256 is None or sha256_file(staged_path).casefold() != expected_sha256.casefold():
        raise OSError("暂存原件SHA-256在提交前发生变化")


def _same_source_reference_id(
    db: Session,
    *,
    item: StatementImport,
    source_path: Path,
) -> int | None:
    other_sources = db.execute(
        select(StatementImport.id, StatementImport.stored_path).where(
            StatementImport.id != item.id
        )
    ).all()
    for other_id, other_stored_path in other_sources:
        other_path = Path(other_stored_path)
        try:
            other_path.lstat()
        except FileNotFoundError:
            # A currently absent path cannot alias the existing source inode.
            continue
        except (OSError, RuntimeError) as exc:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail=f"无法安全检查导入记录 #{other_id} 的原件路径，已停止删除",
            ) from exc
        try:
            if source_path.samefile(other_path):
                return int(other_id)
        except (OSError, RuntimeError) as exc:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail=f"无法安全比较导入记录 #{other_id} 的原件路径，已停止删除",
            ) from exc
    return None


def _rollback_and_restore_source(
    db: Session,
    *,
    source_path: Path | None,
    staged_path: Path | None,
    expected_sha256: str | None,
) -> None:
    rollback_error: Exception | None = None
    try:
        db.rollback()
    except Exception as exc:  # File restoration must still be attempted.
        rollback_error = exc

    restore_error: OSError | None = None
    if source_path is not None and staged_path is not None:
        try:
            if _path_exists_strict(staged_path):
                staged_stat = staged_path.lstat()
                if (
                    not stat_module.S_ISREG(staged_stat.st_mode)
                    or expected_sha256 is None
                    or sha256_file(staged_path).casefold()
                    != expected_sha256.casefold()
                ):
                    raise OSError("暂存原件无法证明仍为删除前原件")
                if _path_exists_strict(source_path):
                    raise OSError("原路径已被占用")
                staged_path.replace(source_path)
        except OSError as exc:
            restore_error = exc
    if restore_error is not None:
        raise HTTPException(
            status_code=500,
            detail="删除未提交且原件自动恢复失败，请停止操作并检查数据目录",
        ) from restore_error
    if rollback_error is not None:
        raise rollback_error


@router.get("")
def list_statement_imports(db: Session = Depends(get_db)) -> list[dict]:
    items = db.scalars(select(StatementImport).order_by(StatementImport.created_at.desc())).all()
    return [_statement_dict(item) for item in items]


def _store_parse_and_create_statement(
    *,
    data: bytes,
    detected_suffix: str,
    detected_mime: str,
    original_name: str | None,
    db: Session,
) -> dict:
    # The source file, duplicate decision, OCR result, and database row form one
    # critical section with recognition, confirmation, and deletion. This
    # helper runs in FastAPI's worker pool so waiting for the lock or OCR cannot
    # block the application's asyncio event loop.
    with _STATEMENT_RECOGNITION_LOCK:
        settings = get_settings()
        statement_root = settings.data_root / "statement_imports"
        expected_path, expected_sha256, created_by_request = _upload_target_preflight(
            statement_root,
            data=data,
            suffix=detected_suffix,
        )
        upload_pending_marker = (
            _create_upload_pending_marker(expected_path, sha256=expected_sha256)
            if created_by_request
            else None
        )
        stored_path = expected_path
        commit_attempted = False
        item_id: int | None = None
        try:
            stored_path, digest = store_bytes(
                data=data,
                # The storage suffix and parser path are derived from magic bytes.
                original_name=f"statement{detected_suffix}",
                directory=statement_root,
            )
            if digest.casefold() != expected_sha256.casefold():
                raise RuntimeError("账单原件落盘结果无法安全验证")
            _require_trusted_upload_source(
                stored_path,
                expected_path=expected_path,
                expected_sha256=expected_sha256,
            )

            parsed = parse_empf_statement(stored_path)
            _begin_immediate(db)
            # Recognition may be slow. Re-check the exact file after obtaining
            # the database write lock so a file changed during parsing can
            # never be recorded with a stale digest.
            _require_trusted_upload_source(
                stored_path,
                expected_path=expected_path,
                expected_sha256=expected_sha256,
            )
            duplicate = db.scalar(
                select(StatementImport).where(StatementImport.sha256 == digest)
            )
            if duplicate:
                if not _duplicate_source_is_trusted(
                    duplicate,
                    expected_path=expected_path,
                    expected_sha256=expected_sha256,
                    created_by_request=created_by_request,
                ):
                    raise HTTPException(
                        status_code=409,
                        detail=(
                            "已有同哈希导入记录的原件缺失或完整性异常，"
                            "已停止重复导入，请先检查原记录"
                        ),
                    )
                db.rollback()
                _cleanup_new_upload_source(
                    path=expected_path,
                    expected_sha256=expected_sha256,
                    created=created_by_request,
                )
                duplicate_result = {**_statement_dict(duplicate), "duplicate": True}
                if not _remove_upload_pending_marker(upload_pending_marker):
                    duplicate_result["upload_recovery_pending"] = True
                return duplicate_result

            semantic_duplicate = None
            semantic_key = (
                parsed.account_number,
                parsed.as_of_date.isoformat() if parsed.as_of_date else None,
                parsed.total_balance,
            )
            if all(semantic_key):
                for previous in db.scalars(
                    select(StatementImport).order_by(StatementImport.id.desc())
                ).all():
                    values = previous.reviewed_json or previous.extracted_json or {}
                    previous_key = (
                        values.get("account_number"),
                        values.get("as_of_date"),
                        values.get("total_balance"),
                    )
                    if tuple(str(value) for value in previous_key) == tuple(
                        str(value) for value in semantic_key
                    ):
                        semantic_duplicate = previous
                        parsed.warnings.insert(
                            0,
                            f"疑似重复账单：关键字段与导入记录#{previous.id}相同，请核对",
                        )
                        break
            item = StatementImport(
                id=_next_entity_id(db, StatementImport),
                original_name=original_name or stored_path.name,
                stored_path=str(stored_path),
                sha256=digest,
                mime_type=detected_mime,
                parser_name=f"LOCAL_OCR_{parsed.document_type.upper()}",
                status="NEEDS_REVIEW",
                parser_version=OCR_PARSER_VERSION,
                raw_text=parsed.raw_text,
                extracted_json=parsed.extracted_dict(),
                confidence_json=parsed.confidence,
                warnings_json=parsed.warnings,
                duplicate_of_id=semantic_duplicate.id if semantic_duplicate else None,
            )
            item_id = item.id
            db.add(item)
            commit_attempted = True
            db.commit()
            db.refresh(item)
            result = {**_statement_dict(item), "duplicate": False}
            if not _remove_upload_pending_marker(upload_pending_marker):
                result["upload_recovery_pending"] = True
            return result
        except Exception as upload_exc:
            rollback_error: Exception | None = None
            try:
                db.rollback()
            except Exception as exc:
                rollback_error = exc

            if commit_attempted and item_id is not None:
                try:
                    committed_result = _reconcile_statement_upload_commit_outcome(
                        import_id=item_id,
                        stored_path=stored_path,
                        expected_sha256=expected_sha256,
                    )
                except Exception as outcome_exc:
                    raise HTTPException(
                        status_code=500,
                        detail=(
                            "账单上传提交结果无法自动确认，原件已保留；"
                            "请立即停止操作并人工检查数据库及账单原件目录"
                        ),
                    ) from outcome_exc
                if committed_result is not None:
                    if not _remove_upload_pending_marker(upload_pending_marker):
                        committed_result["upload_recovery_pending"] = True
                    return committed_result

            try:
                _cleanup_new_upload_source(
                    path=expected_path,
                    expected_sha256=expected_sha256,
                    created=created_by_request,
                )
            except Exception as cleanup_exc:
                raise HTTPException(
                    status_code=500,
                    detail=(
                        "账单上传未完成，新原件已保留安全对账标记；"
                        "请停止操作，待数据库写锁释放后重启系统自动清理"
                    ),
                ) from cleanup_exc
            if not _remove_upload_pending_marker(upload_pending_marker):
                raise HTTPException(
                    status_code=500,
                    detail=(
                        "账单上传未完成且安全对账标记暂未清理；"
                        "请停止操作并安全重启系统完成对账"
                    ),
                ) from upload_exc
            if rollback_error is not None:
                raise rollback_error
            raise upload_exc


@router.post("", status_code=201)
async def upload_statement(file: UploadFile = File(...), db: Session = Depends(get_db)) -> dict:
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="文件不能超过25MB")
    if not data:
        raise HTTPException(status_code=400, detail="文件为空")
    detected_format = detect_statement_format(data)
    if not detected_format:
        raise HTTPException(
            status_code=415,
            detail="文件内容不是有效的JPG、PNG或PDF；已拒绝伪装或未知格式文件",
        )
    detected_suffix, detected_mime = detected_format

    return await run_in_threadpool(
        _store_parse_and_create_statement,
        data=data,
        detected_suffix=detected_suffix,
        detected_mime=detected_mime,
        original_name=file.filename,
        db=db,
    )


@router.get("/{import_id}")
def get_statement_import(import_id: int, db: Session = Depends(get_db)) -> dict:
    return _statement_dict(_require_statement(db, import_id))


@router.delete("/{import_id}")
def delete_statement_import(
    import_id: int,
    payload: StatementDeleteRequest | None = Body(default=None),
    db: Session = Depends(get_db),
) -> dict:
    """Delete an unconfirmed import or reverse an unused confirmed posting.

    The shared recognition lock prevents a delete from racing OCR, Sol, or
    confirmation.  BEGIN IMMEDIATE also serializes the reference checks against
    Settlement and other financial writes.
    """

    with _STATEMENT_RECOGNITION_LOCK:
        _begin_immediate(db)
        item = db.get(StatementImport, import_id)
        if item is None:
            db.rollback()
            raise HTTPException(status_code=404, detail="导入记录不存在")

        confirmed_snapshot: BalanceSnapshot | None = None
        if item.status == "CONFIRMED":
            if payload is None:
                db.rollback()
                raise HTTPException(status_code=422, detail="删除已确认入账记录必须填写原因")
            linked_snapshots = db.scalars(
                select(BalanceSnapshot).where(BalanceSnapshot.statement_import_id == item.id)
            ).all()
            if len(linked_snapshots) != 1:
                _delete_conflict(
                    db,
                    "已确认入账记录必须且只能关联一条历史结余，当前关系异常，已停止删除",
                )
            confirmed_snapshot = linked_snapshots[0]
            if (
                item.confirmed_snapshot_id != confirmed_snapshot.id
                or item.confirmed_account_id is None
                or item.confirmed_account_id != confirmed_snapshot.account_id
                or item.confirmed_at is None
                or confirmed_snapshot.source_type != "STATEMENT_IMPORT"
            ):
                _delete_conflict(
                    db,
                    "已确认入账记录与历史结余的双向关系不一致，已停止删除",
                )

            linked_settlement_id = db.scalar(
                select(SettlementAccountLine.settlement_id)
                .where(
                    (SettlementAccountLine.beginning_snapshot_id == confirmed_snapshot.id)
                    | (SettlementAccountLine.closing_snapshot_id == confirmed_snapshot.id)
                )
                .limit(1)
            )
            if linked_settlement_id is not None:
                _delete_conflict(
                    db,
                    f"历史结余已被Settlement #{linked_settlement_id}引用，不能撤销入账或删除",
                )

            logical_references = _statement_delete_logical_references(
                db,
                import_id=item.id,
                snapshot_id=confirmed_snapshot.id,
            )
            if logical_references:
                _delete_conflict(
                    db,
                    "已确认入账记录或历史结余已被以下资料引用，不能删除："
                    + "、".join(logical_references),
                )
        else:
            if item.status != "NEEDS_REVIEW" or any(
                value is not None
                for value in (
                    item.confirmed_account_id,
                    item.confirmed_snapshot_id,
                    item.confirmed_at,
                )
            ):
                _delete_conflict(
                    db,
                    "导入记录状态或确认痕迹异常，不能按未确认记录删除，请人工检查",
                )
            linked_snapshot_id = db.scalar(
                select(BalanceSnapshot.id)
                .where(BalanceSnapshot.statement_import_id == item.id)
                .limit(1)
            )
            if linked_snapshot_id is not None:
                _delete_conflict(db, "未确认导入记录已异常关联历史结余，不能删除")

        dependent_duplicate_id = db.scalar(
            select(StatementImport.id)
            .where(StatementImport.duplicate_of_id == item.id)
            .order_by(StatementImport.id)
            .limit(1)
        )
        if dependent_duplicate_id is not None:
            _delete_conflict(
                db,
                f"导入记录仍有后继重复记录 #{dependent_duplicate_id}，请先处理后继记录",
            )

        shared_source_id = db.scalar(
            select(StatementImport.id)
            .where(
                StatementImport.id != item.id,
                StatementImport.stored_path == item.stored_path,
            )
            .limit(1)
        )
        if shared_source_id is not None:
            _delete_conflict(
                db,
                f"导入原件路径同时被记录 #{shared_source_id}引用，已停止删除",
            )

        source_path, actual_source_sha256 = _checked_statement_source(
            db,
            item=item,
            require_integrity=confirmed_snapshot is not None,
        )
        if source_path is not None:
            same_source_id = _same_source_reference_id(
                db,
                item=item,
                source_path=source_path,
            )
            if same_source_id is not None:
                _delete_conflict(
                    db,
                    f"导入原件物理文件同时被记录 #{same_source_id}引用，已停止删除",
                )
        source_file_found = source_path is not None
        previous_status = item.status
        source_sha256 = item.sha256
        original_name = item.original_name
        had_ai_recognition = item.ai_recognition_json is not None
        confirmed_account_id = item.confirmed_account_id
        confirmed_snapshot_id = confirmed_snapshot.id if confirmed_snapshot else None
        confirmed_snapshot_summary = (
            _confirmed_snapshot_audit_summary(db, snapshot=confirmed_snapshot)
            if confirmed_snapshot is not None
            else None
        )
        staged_path = _pending_source_path(source_path)
        source_cleanup_details = {
            "method": "ATOMIC_SAME_DIRECTORY_STAGE_THEN_UNLINK_AFTER_COMMIT",
            "staged_path": str(staged_path) if staged_path is not None else None,
            "sha256": actual_source_sha256,
        }

        try:
            if confirmed_snapshot is not None:
                item.confirmed_snapshot_id = None
                db.flush()
                snapshot_result = db.execute(
                    delete(BalanceSnapshot).where(BalanceSnapshot.id == confirmed_snapshot.id)
                )
                if snapshot_result.rowcount != 1:
                    _delete_conflict(db, "历史结余状态已变化，请刷新后重试")

                import_result = db.execute(
                    delete(StatementImport).where(StatementImport.id == item.id)
                )
                if import_result.rowcount != 1:
                    _delete_conflict(db, "导入记录状态已变化，请刷新后重试")
                db.add(
                    AuditEvent(
                        action="STATEMENT_IMPORT_CONFIRMATION_REVERSED_AND_DELETED",
                        entity_type="STATEMENT_IMPORT",
                        entity_id=None,
                        details_json={
                            "deleted_import_id": item.id,
                            "deleted_snapshot_id": confirmed_snapshot_id,
                            "confirmed_account_id": confirmed_account_id,
                            "reason": payload.reason,
                            "original_name": original_name,
                            "sha256": source_sha256,
                            "source_file_sha256": actual_source_sha256,
                            "previous_status": previous_status,
                            "had_ai_recognition": had_ai_recognition,
                            "source_file_found": source_file_found,
                            **confirmed_snapshot_summary,
                            "source_cleanup": source_cleanup_details,
                        },
                    )
                )
            else:
                db.add(
                    AuditEvent(
                        action="STATEMENT_IMPORT_DELETED",
                        entity_type="STATEMENT_IMPORT",
                        entity_id=None,
                        details_json={
                            "deleted_import_id": item.id,
                            "sha256": source_sha256,
                            "source_file_sha256": actual_source_sha256,
                            "previous_status": previous_status,
                            "had_ai_recognition": had_ai_recognition,
                            "source_file_found": source_file_found,
                            "source_cleanup": source_cleanup_details,
                        },
                    )
                )
                import_result = db.execute(
                    delete(StatementImport).where(StatementImport.id == item.id)
                )
                if import_result.rowcount != 1:
                    _delete_conflict(db, "导入记录状态已变化，请刷新后重试")

            db.flush()
            _stage_source_file(source_path, staged_path)
            _validate_staged_source(
                source_path=source_path,
                staged_path=staged_path,
                expected_sha256=actual_source_sha256,
            )
        except IntegrityError as exc:
            _rollback_and_restore_source(
                db,
                source_path=source_path,
                staged_path=staged_path,
                expected_sha256=actual_source_sha256,
            )
            raise HTTPException(
                status_code=409,
                detail="导入记录已被其他资料引用或状态已变化，不能删除",
            ) from exc
        except OperationalError as exc:
            _rollback_and_restore_source(
                db,
                source_path=source_path,
                staged_path=staged_path,
                expected_sha256=actual_source_sha256,
            )
            if _is_sqlite_busy(exc):
                raise HTTPException(
                    status_code=409,
                    detail="数据库正在处理另一笔财务写入，请稍后重试",
                ) from exc
            raise
        except SQLAlchemyError:
            _rollback_and_restore_source(
                db,
                source_path=source_path,
                staged_path=staged_path,
                expected_sha256=actual_source_sha256,
            )
            raise
        except OSError as exc:
            _rollback_and_restore_source(
                db,
                source_path=source_path,
                staged_path=staged_path,
                expected_sha256=actual_source_sha256,
            )
            raise HTTPException(status_code=409, detail="导入原件无法安全暂存，已停止删除") from exc

        try:
            db.commit()
        except Exception as commit_exc:
            rollback_error: Exception | None = None
            try:
                db.rollback()
            except Exception as exc:
                rollback_error = exc
            try:
                if source_path is not None and staged_path is not None and actual_source_sha256:
                    deletion_committed = reconcile_statement_delete_commit_outcome(
                        import_id=import_id,
                        original_path=source_path,
                        pending_path=staged_path,
                        expected_sha256=actual_source_sha256,
                    )
                else:
                    deletion_committed = (
                        reconcile_statement_delete_without_source_commit_outcome(
                            import_id=import_id
                        )
                    )
            except RuntimeError as outcome_exc:
                raise HTTPException(
                    status_code=500,
                    detail=(
                        "删除提交结果无法自动确认，待处理原件已保留；"
                        "请立即停止操作并重启系统进行安全对账"
                    ),
                ) from outcome_exc

            if not deletion_committed:
                if rollback_error is not None:
                    raise rollback_error
                if isinstance(commit_exc, IntegrityError):
                    raise HTTPException(
                        status_code=409,
                        detail="导入记录已被其他资料引用或状态已变化，不能删除",
                    ) from commit_exc
                if isinstance(commit_exc, OperationalError) and _is_sqlite_busy(commit_exc):
                    raise HTTPException(
                        status_code=409,
                        detail="数据库正在处理另一笔财务写入，请稍后重试",
                    ) from commit_exc
                raise commit_exc

        source_file_deleted = False
        cleanup_pending = False
        cleanup_audit_failed = False
        if staged_path is not None:
            try:
                staged_path.unlink()
                source_file_deleted = True
            except OSError as cleanup_exc:
                try:
                    cleanup_pending = _path_exists_strict(staged_path)
                except OSError:
                    # If absence cannot be proven, preserve the safer pending state.
                    cleanup_pending = True
                source_file_deleted = not cleanup_pending
                if cleanup_pending:
                    db.add(
                        AuditEvent(
                            action="STATEMENT_IMPORT_SOURCE_FILE_CLEANUP_PENDING",
                            entity_type="STATEMENT_IMPORT",
                            entity_id=None,
                            details_json={
                                "deleted_import_id": import_id,
                                "deleted_snapshot_id": confirmed_snapshot_id,
                                "staged_path": str(staged_path),
                                "sha256": actual_source_sha256,
                                "recorded_sha256": source_sha256,
                                "cleanup_error_type": type(cleanup_exc).__name__,
                            },
                        )
                    )
                    try:
                        db.commit()
                    except OperationalError:
                        try:
                            db.rollback()
                        except Exception:
                            pass
                        cleanup_audit_failed = True
                    except SQLAlchemyError:
                        try:
                            db.rollback()
                        except Exception:
                            pass
                        cleanup_audit_failed = True

        result = {
            "deleted": True,
            "import_id": import_id,
            "source_file_deleted": source_file_deleted,
        }
        if confirmed_snapshot_id is not None:
            result["snapshot_id"] = confirmed_snapshot_id
        if cleanup_pending:
            result["source_file_cleanup_pending"] = True
        if cleanup_audit_failed:
            result["cleanup_audit_failed"] = True
        return result


@router.get("/{import_id}/file")
def get_statement_file(import_id: int, db: Session = Depends(get_db)) -> FileResponse:
    item = _require_statement(db, import_id)
    return evidence_file_response(
        stored_path=item.stored_path,
        root=get_settings().data_root / "statement_imports",
        expected_sha256=item.sha256,
        expected_size_bytes=None,
        media_type=item.mime_type,
        filename=item.original_name,
        statement_preview=True,
    )


@router.post("/{import_id}/reparse")
def reparse_statement(import_id: int, db: Session = Depends(get_db)) -> dict:
    with _STATEMENT_RECOGNITION_LOCK:
        item = _require_statement(db, import_id)
        if item.status == "CONFIRMED":
            raise HTTPException(status_code=409, detail="已确认入账的文件不能重新识别")
        if item.ai_recognition_json is not None:
            raise HTTPException(
                status_code=409,
                detail="Sol已基于当前OCR结果完成比对；为保留审计基线，不能重新执行OCR",
            )
        parsed = parse_empf_statement(Path(item.stored_path))
        item.parser_name = f"LOCAL_OCR_{parsed.document_type.upper()}"
        item.parser_version = OCR_PARSER_VERSION
        item.raw_text = parsed.raw_text
        item.extracted_json = parsed.extracted_dict()
        item.confidence_json = parsed.confidence
        item.warnings_json = parsed.warnings
        db.commit()
        return _statement_dict(item)


@router.post("/{import_id}/ai-recognize")
def recognize_statement_with_ai(
    import_id: int,
    db: Session = Depends(get_db),
    _request_guard: None = Depends(require_financial_system_request),
) -> dict:
    """Create a separate Sol review candidate for an unconfirmed import.

    This route deliberately does not update OCR extraction, reviewed values,
    account data, balance snapshots, transactions, or settlements.
    """

    # The app-server is a single local channel. Holding this route-level lock
    # also makes the idempotency check atomic, so concurrent clicks cannot
    # consume the user's subscription twice for the same statement.
    with _STATEMENT_RECOGNITION_LOCK:
        item = _require_statement(db, import_id)
        if item.status == "CONFIRMED":
            raise HTTPException(status_code=409, detail="已确认入账的文件不能再进行AI识别")
        if item.ai_recognition_json is not None:
            return {**_statement_dict(item), "idempotent": True}
        path = Path(item.stored_path)
        statement_root = get_settings().data_root / "statement_imports"
        if not path.exists() or not is_within(path, statement_root):
            raise HTTPException(status_code=404, detail="原始文件不存在或路径不安全")
        ocr_values = dict(item.extracted_json or {})

        try:
            ai_values = get_codex_app_server().recognize_statement(path)
        except CodexIntegrationError as exc:
            raise_ai_http_error(exc)

        review = build_ai_review_result(ocr_values, ai_values)
        recognized_at = datetime.now(timezone.utc)
        item.ai_recognition_json = review
        item.ai_status = review["status"]
        item.ai_model = FIXED_AI_MODEL
        item.ai_recognized_at = recognized_at
        db.add(
            AuditEvent(
                action="STATEMENT_AI_RECOGNIZED",
                entity_type="STATEMENT_IMPORT",
                entity_id=item.id,
                details_json={
                    "model": FIXED_AI_MODEL,
                    "parser_version": AI_PARSER_VERSION,
                    "status": review["status"],
                    "conflict_fields": [value["field"] for value in review["conflicts"]],
                    "model_escalation": "DISABLED",
                    "financial_data_mutated": False,
                },
            )
        )
        db.commit()
        db.refresh(item)
        return _statement_dict(item)


def _platform_for_statement(db: Session, scheme_name: str | None, trustee: str | None) -> Platform:
    target_name = scheme_name or trustee or "eMPF 待确认平台"
    existing = db.scalar(select(Platform).where(Platform.name == target_name))
    if existing:
        return existing
    base_code = "EMPF"
    code = base_code
    suffix = 1
    while db.scalar(select(Platform).where(Platform.code == code)):
        suffix += 1
        code = f"{base_code}-{suffix}"
    item = Platform(name=target_name, code=code, trustee=trustee, remark="由eMPF账单导入自动创建，待财务确认")
    db.add(item)
    db.flush()
    return item


def _confirm_profiles(
    db: Session, item: StatementImport | None, account: SubAccount,
    profile: StatementProfileConfirmation | None,
) -> None:
    client = account.client
    if account.status != "DRAFT" and client.status != "DRAFT":
        if profile is not None:
            raise HTTPException(409, "客户及账户已完成确认，请刷新；导入不能修改现有收费计划或管理日期")
        return
    if profile is None:
        raise HTTPException(400, "请在导入确认中一并补全FC、收费计划和管理日期")
    if client.status == "CLOSED" or account.status != "DRAFT":
        raise HTTPException(409, "仅待确认账户及其未关闭客户可在导入时补全")
    if db.scalar(select(SettlementAccountLine.id).where(SettlementAccountLine.account_id == account.id)):
        raise HTTPException(409, "该账户已有结算引用，不能通过导入调整档案")
    if not db.get(FeePlan, profile.fee_plan_id):
        raise HTTPException(404, "Fee Plan不存在")
    platform_id = profile.platform_id or account.platform_id
    if not platform_id or not db.get(Platform, platform_id):
        raise HTTPException(400, "请确认Platform")
    if profile.end_date and profile.end_date < profile.start_date:
        raise HTTPException(400, "账户结束日期不能早于开始日期")
    if db.scalar(select(SubAccount.id).where(
        SubAccount.platform_id == platform_id,
        SubAccount.account_number == account.account_number,
        SubAccount.id != account.id,
    )):
        raise HTTPException(409, "同一Platform下的Account Number必须唯一")
    if client.status == "DRAFT":
        if not profile.fc_id or not profile.management_start_date:
            raise HTTPException(400, "请确认客户FC和开始管理日期")
        if not db.get(FC, profile.fc_id):
            raise HTTPException(404, "FC不存在")
    elif any(value is not None for value in (
        profile.fc_id, profile.management_start_date, profile.contact, profile.client_remark,
    )):
        raise HTTPException(409, "已有客户资料不能通过新账户导入改写，请刷新后核对")

    before = {"client_status": client.status, "account_status": account.status,
              "platform_id": account.platform_id, "fee_plan_id": account.fee_plan_id}
    if client.status == "DRAFT":
        client.fc_id = profile.fc_id
        client.management_start_date = profile.management_start_date
        client.contact = profile.contact
        client.remark = profile.client_remark
        client.status = "ACTIVE"
    account.platform_id = platform_id
    account.fee_plan_id = profile.fee_plan_id
    account.start_date = profile.start_date
    account.end_date = profile.end_date
    account.remark = profile.account_remark
    account.status = "ACTIVE"
    db.add(AuditEvent(action="STATEMENT_PROFILES_CONFIRMED" if item else "ACCOUNT_PROFILE_CONFIRMED",
                      entity_type="STATEMENT_IMPORT" if item else "SUB_ACCOUNT",
                      entity_id=item.id if item else account.id, details_json={"client_id": client.id,
                      "account_id": account.id, "before": before,
                      "confirmed": profile.model_dump(mode="json")}))


@profile_router.post("/{account_id}/confirm-profile")
def confirm_account_profile(
    account_id: int, payload: StatementProfileConfirmation, db: Session = Depends(get_db),
) -> dict:
    """Complete a draft once, including drafts made without a statement."""
    with _STATEMENT_RECOGNITION_LOCK:
        _begin_immediate(db)
        account = db.get(SubAccount, account_id)
        if not account:
            raise HTTPException(404, "子账户不存在")
        for item in db.scalars(select(StatementImport).where(StatementImport.confirmed_account_id == account.id)):
            snapshot = db.get(BalanceSnapshot, item.confirmed_snapshot_id) if item.confirmed_snapshot_id else None
            if (item.status != "CONFIRMED" or snapshot is None or snapshot.account_id != account.id
                    or snapshot.statement_import_id != item.id):
                raise HTTPException(409, "导入来源关联不完整，请核对原记录")
            _checked_statement_source(db, item=item, require_integrity=True, operation="确认档案")
        _confirm_profiles(db, None, account, payload)
        db.commit()
        return {"account_id": account.id, "client_id": account.client_id}


@router.post("/{import_id}/confirm-profile")
def confirm_statement_profile(
    import_id: int, payload: StatementProfileConfirmation, db: Session = Depends(get_db),
) -> dict:
    with _STATEMENT_RECOGNITION_LOCK:
        _begin_immediate(db)
        item = _require_statement(db, import_id)
        account = db.get(SubAccount, item.confirmed_account_id) if item.confirmed_account_id else None
        snapshot = db.get(BalanceSnapshot, item.confirmed_snapshot_id) if item.confirmed_snapshot_id else None
        if (item.status != "CONFIRMED" or account is None or snapshot is None
                or snapshot.account_id != account.id or snapshot.statement_import_id != item.id):
            raise HTTPException(409, "该导入尚未入账或来源关联不完整，请核对原记录")
        _checked_statement_source(db, item=item, require_integrity=True, operation="确认档案")
        _confirm_profiles(db, item, account, payload)
        db.commit()
        return {"statement_import": _statement_dict(item), "account_id": account.id,
                "client_id": account.client_id, "snapshot_id": snapshot.id}


@router.post("/{import_id}/confirm")
def confirm_statement(
    import_id: int,
    payload: StatementConfirmRequest,
    db: Session = Depends(get_db),
) -> dict:
    # Confirmation, OCR reparse, and Sol recognition all share one critical
    # section. A snapshot can therefore never be posted from a baseline that
    # changes while an independent recognition is still in flight.
    with _STATEMENT_RECOGNITION_LOCK:
        return _confirm_statement_locked(import_id, payload, db)


def _confirm_statement_locked(
    import_id: int,
    payload: StatementConfirmRequest,
    db: Session,
) -> dict:
    _begin_immediate(db)
    item = _require_statement(db, import_id)
    if item.status == "CONFIRMED":
        raise HTTPException(status_code=409, detail="该文件已经确认入账")
    _checked_statement_source(db, item=item, require_integrity=True, operation="确认入账")

    extracted = item.extracted_json or {}
    document_type = extracted.get("document_type")
    ai_review = item.ai_recognition_json or {}
    ai_values = ai_review.get("values") or ai_review.get("extracted") or {}
    sol_document_type = ai_values.get("document_type") if isinstance(ai_values, dict) else None
    sol_balance_page_override = (
        document_type == "unknown"
        and sol_document_type == "empf_account_page"
        and item.ai_status in {"AGREED", "CONFLICT", "INCOMPLETE"}
    )
    if document_type != "empf_account_page" and not sol_balance_page_override:
        label = DOCUMENT_TYPE_LABELS.get(str(document_type), DOCUMENT_TYPE_LABELS["unknown"])
        raise HTTPException(
            status_code=409,
            detail=f"该文件被识别为“{label}”，不是账户余额页面，禁止生成历史结余",
        )
    if sol_balance_page_override and payload.luna_document_type_reviewed is not True:
        raise HTTPException(
            status_code=409,
            detail="本地OCR未能确认文档类型；财务必须查看原件并勾选已确认采用Sol余额页分类",
        )

    # Recompute the current review contract in memory. Legacy holding conflicts
    # remain in the saved OCR/Sol audit record, but cannot block confirmation.
    current_ai_review = build_ai_review_result(extracted, ai_values) if item.ai_recognition_json else {}
    ai_requires_acknowledgement = bool(
        item.ai_recognition_json
        and (
            item.ai_status not in {"AGREED", "CONFLICT", "INCOMPLETE"}
            or current_ai_review.get("recognition_requires_human_review")
            or any(not is_retired_holding_field(entry.get("field")) for entry in ai_review.get("conflicts", []))
            or any(not is_retired_holding_field(entry.get("field")) for entry in ai_review.get("uncorroborated", []))
            or any(not is_retired_holding_field(field) for field in ai_review.get("validation_failures", []))
            or any(not is_retired_holding_field(field) for field in ai_review.get("uncertain_critical_fields", []))
        )
    )
    if ai_requires_acknowledgement and payload.ai_conflicts_reviewed is not True:
        raise HTTPException(
            status_code=409,
            detail="Sol识别存在冲突、不确定或校验异常；财务必须勾选已逐项人工核对后才能入账",
        )

    if payload.defer_profile and payload.profile is not None:
        raise HTTPException(400, "暂缓补全时不能同时提交启用资料")
    requested_client = db.get(Client, payload.client_id) if payload.client_id is not None else None
    if payload.client_id is not None:
        if requested_client is None:
            raise HTTPException(status_code=404, detail="所选客户不存在，请刷新后重新选择")
        if normalized_client_name(requested_client.name) != normalized_client_name(payload.client_name):
            raise HTTPException(status_code=409, detail="Client Name与所选客户不一致，请核对原件和客户归属")

    account: SubAccount | None = None
    if payload.account_id:
        account = db.get(SubAccount, payload.account_id)
        if not account:
            raise HTTPException(status_code=404, detail="指定的Sub Account不存在")
        if payload.account_platform_id is None and (
            account.platform_id is not None or account.status != "DRAFT" or (payload.profile is None and not payload.defer_profile)
        ):
            raise HTTPException(status_code=400, detail="明确选择已有Sub Account时必须同时确认Platform")
        if account.platform_id != payload.account_platform_id:
            raise HTTPException(status_code=409, detail="所选Sub Account的Platform已变化，请刷新后重新选择")
        if account.account_number != payload.account_number:
            raise HTTPException(status_code=400, detail="Account Number与指定账户不一致")
        if requested_client is not None and account.client_id != requested_client.id:
            raise HTTPException(status_code=409, detail="所选子账户不属于所选客户，请重新核对")
    elif payload.account_platform_id is not None:
        raise HTTPException(status_code=400, detail="未选择Sub Account时不能单独提交Platform")
    else:
        candidates = db.scalars(
            select(SubAccount).where(SubAccount.account_number == payload.account_number)
        ).all()
        if requested_client is not None:
            candidates = [candidate for candidate in candidates if candidate.client_id == requested_client.id]
        if len(candidates) == 1:
            account = candidates[0]
        elif len(candidates) > 1:
            scheme_matches = [
                candidate
                for candidate in candidates
                if payload.scheme_name
                and candidate.scheme_name
                and candidate.scheme_name.strip().casefold() == payload.scheme_name.strip().casefold()
            ]
            if len(scheme_matches) == 1:
                account = scheme_matches[0]
            else:
                raise HTTPException(
                    status_code=409,
                    detail="多个Platform存在相同Account Number，请在复核页明确选择Sub Account",
                )

    created_draft = False
    created_client = False
    if not account:
        client = requested_client
        if client is not None and client.status == "CLOSED":
            raise HTTPException(status_code=409, detail="已关闭客户不能新增子账户")
        if client is None:
            matching_ids = [
                client_id for client_id, name in db.execute(select(Client.id, Client.name))
                if normalized_client_name(name) == normalized_client_name(payload.client_name)
            ]
            if matching_ids:
                raise HTTPException(
                    status_code=409,
                    detail="已有同名客户，请在客户归属中选择已有客户，再新增他的子账户；若确为不同的人，请先建立独立客户档案后明确选择",
                )
        if payload.defer_profile and not (payload.scheme_name or "").strip():
            raise HTTPException(400, "请先核实并填写平台计划名称，再建立待补全账户")
        platform = (db.get(Platform, payload.profile.platform_id)
                    if payload.profile and payload.profile.platform_id
                    else _platform_for_statement(db, payload.scheme_name, payload.trustee))
        if platform is None:
            raise HTTPException(404, "Platform不存在")
        if db.scalar(select(SubAccount.id).where(
            SubAccount.platform_id == platform.id,
            SubAccount.account_number == payload.account_number,
        )) is not None:
            raise HTTPException(status_code=409, detail="该平台账户已属于其他客户，请核对客户归属和账户号码")
        if client is None:
            client = Client(
                id=_next_entity_id(db, Client),
                name=payload.client_name,
                status="DRAFT",
                remark="由eMPF账单导入创建，待补全FC",
            )
            db.add(client)
            db.flush()
            created_client = True
        account = SubAccount(
            id=_next_entity_id(db, SubAccount),
            client_id=client.id,
            platform_id=platform.id,
            fee_plan_id=None,
            account_number=payload.account_number,
            scheme_name=payload.scheme_name,
            currency="HKD",
            status="DRAFT",
            remark="由eMPF账单导入创建，待补全Fee Plan",
        )
        db.add(account)
        db.flush()
        created_draft = True
    elif normalized_client_name(account.client.name) != normalized_client_name(payload.client_name):
        raise HTTPException(status_code=409, detail="Account Number已存在，但Client Name不一致")
    elif (
        payload.scheme_name
        and account.scheme_name
        and account.scheme_name.strip().casefold() != payload.scheme_name.strip().casefold()
    ):
        raise HTTPException(status_code=409, detail="账单Scheme与选定Sub Account不一致")

    if payload.defer_profile:
        if account.status != "DRAFT" or account.client.status == "CLOSED":
            raise HTTPException(409, "账户状态已变化，请刷新后核对")
        if not created_draft and (payload.account_id != account.id or payload.client_id != account.client_id):
            raise HTTPException(409, "请明确选择已有客户及待补全账户")
        if db.scalar(select(SettlementAccountLine.id).where(SettlementAccountLine.account_id == account.id)):
            raise HTTPException(409, "该账户已有结算引用，不能暂缓补全")
    else:
        _confirm_profiles(db, item, account, payload.profile)

    snapshot = BalanceSnapshot(
        id=_next_entity_id(db, BalanceSnapshot),
        account_id=account.id,
        as_of_date=payload.as_of_date,
        total_balance_cents=to_cents(payload.total_balance),
        currency="HKD",
        source_type="STATEMENT_IMPORT",
        statement_import_id=item.id,
        holdings_json=[],
        remark="由账单人工确认的历史结余",
    )
    db.add(snapshot)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="该账户在同一天已经有历史结余") from exc

    reviewed_values = {
        **{key: value for key, value in extracted.items() if not is_retired_holding_field(key)},
        **payload.model_dump(
            mode="json",
            exclude={
                "account_id",
                "client_id",
                "account_platform_id",
                "ai_conflicts_reviewed",
                "luna_document_type_reviewed",
                "profile",
                "defer_profile",
            },
        ),
        "document_type": "empf_account_page",
    }
    changes = {
        key: {"recognized": extracted.get(key), "confirmed": value}
        for key, value in reviewed_values.items()
        if extracted.get(key) != value
    }
    item.reviewed_json = reviewed_values
    confirmed_at = datetime.now(timezone.utc)
    item.revision_log_json = [
        *((item.revision_log_json or [])),
        {
            "reviewed_at": confirmed_at.isoformat(),
            "changes": changes,
            "ai_review_acknowledged": bool(payload.ai_conflicts_reviewed),
            "luna_document_type_reviewed": bool(payload.luna_document_type_reviewed),
            "client_id": account.client_id,
        },
    ]
    item.status = "CONFIRMED"
    item.confirmed_account_id = account.id
    item.confirmed_snapshot_id = snapshot.id
    item.confirmed_at = confirmed_at
    db.add(
        AuditEvent(
            action="STATEMENT_CONFIRMED",
            entity_type="STATEMENT_IMPORT",
            entity_id=item.id,
            details_json={
                "account_id": account.id,
                "client_id": account.client_id,
                "created_client": created_client,
                "created_account": created_draft,
                "profile_deferred": payload.defer_profile,
                "snapshot_id": snapshot.id,
                "changes": changes,
                "ai_status": item.ai_status,
                "ai_review_acknowledged": bool(payload.ai_conflicts_reviewed),
                "document_type_source": (
                    "SOL_HUMAN_CONFIRMED" if sol_balance_page_override else "LOCAL_OCR"
                ),
            },
        )
    )
    db.commit()
    db.refresh(snapshot)
    return {
        "statement_import": _statement_dict(item),
        "account_id": account.id,
        "client_id": account.client_id,
        "created_client": created_client,
        "created_account": created_draft,
        "created_draft": created_draft and payload.defer_profile,
        "snapshot": {
            "id": snapshot.id,
            "as_of_date": snapshot.as_of_date.isoformat(),
            "total_balance": money_string(snapshot.total_balance_cents),
        },
    }
