"""Keep voided monthly contributions and their evidence without counting them."""
from alembic import op

revision = "b31f7094c806"
down_revision = "e027a0ee1300"
branch_labels = None
depends_on = None


def upgrade() -> None:
    from app.services.backup import validate_database_structure
    from app.services.transaction_void_contract import (
        FINALIZE_TRIGGER, VOID_TRIGGER_SQL, transaction_void_schema_is_current, upgrade_finalize,
    )

    connection = op.get_bind()
    if not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
    if connection.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one() != down_revision:
        raise RuntimeError("撤销供款迁移要求精确前序数据库")
    validate_database_structure(connection.connection.driver_connection)
    finalize_sql = connection.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", (FINALIZE_TRIGGER,)
    ).scalar_one()
    finalize_sql = upgrade_finalize(finalize_sql)
    connection.exec_driver_sql("ALTER TABLE transactions ADD COLUMN void_reason VARCHAR(500)")
    connection.exec_driver_sql(f"DROP TRIGGER {FINALIZE_TRIGGER}")
    connection.exec_driver_sql(finalize_sql)
    for sql in VOID_TRIGGER_SQL.values():
        connection.exec_driver_sql(sql)
    if not transaction_void_schema_is_current(connection):
        raise RuntimeError("撤销供款迁移未通过保护校验")


def downgrade() -> None:
    raise RuntimeError("不能原地降级供款撤销数据库，请使用升级前完整备份")
