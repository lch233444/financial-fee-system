"""Record confirmed full transfers without changing existing financial rows."""
from alembic import op

revision = "c42a6b7e1400"
down_revision = "b31f7094c806"
branch_labels = None
depends_on = None


def upgrade():
    from app.services.backup import validate_database_structure
    from app.services.transfer_contract import (
        FINALIZE, TABLE, TRANSFER_TRIGGERS, transfer_schema_is_current, upgrade_finalize,
    )

    c = op.get_bind()
    if not c.connection.driver_connection.in_transaction:
        c.exec_driver_sql("BEGIN IMMEDIATE")
    if c.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one() != down_revision:
        raise RuntimeError("全额内部转仓升级要求精确前序数据库")
    validate_database_structure(c.connection.driver_connection)
    sql = upgrade_finalize(c.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", (FINALIZE,)
    ).scalar_one())
    c.exec_driver_sql(TABLE)
    c.exec_driver_sql(f"DROP TRIGGER {FINALIZE}")
    c.exec_driver_sql(sql)
    for guard in TRANSFER_TRIGGERS.values():
        c.exec_driver_sql(guard)
    if not transfer_schema_is_current(c):
        raise RuntimeError("全额内部转仓升级保护校验失败")


def downgrade():
    raise RuntimeError("请使用升级前的完整备份恢复，不能原地降级")
