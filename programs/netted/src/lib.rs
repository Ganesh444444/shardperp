use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("NettEd1111111111111111111111111111111111111");

pub const MAX_OUTCOMES: usize = 8;
pub const SCALE: i128 = 1_000_000;
pub const BPS_DENOM: i128 = 10_000;
pub const SECONDS_PER_YEAR: i128 = 365 * 24 * 60 * 60;

#[program]
pub mod netted {
    use super::*;

    /// Module 1 (`PartitionMarket`): Create a mutually exclusive partition market (2..=8 outcomes)
    /// where exactly one outcome resolves YES (`sum(yes_prices) == 1_000_000`).
    pub fn create_partition_market(
        ctx: Context<CreatePartitionMarket>,
        market_id: u64,
        title: String,
        outcome_labels: Vec<String>,
        yes_prices: Vec<u64>,
        maintenance_bps: u16,
        liquidation_discount_bps: u16,
        yield_apr_bps: u16,
    ) -> Result<()> {
        require!(
            outcome_labels.len() >= 2 && outcome_labels.len() <= MAX_OUTCOMES,
            NettedError::InvalidOutcomeCount
        );
        require!(
            outcome_labels.len() == yes_prices.len(),
            NettedError::LengthMismatch
        );
        require!(title.len() <= 80, NettedError::StringTooLong);
        for lbl in &outcome_labels {
            require!(lbl.len() <= 32, NettedError::StringTooLong);
        }

        validate_partition_prices(&yes_prices)?;

        let market = &mut ctx.accounts.market;
        market.authority = ctx.accounts.authority.key();
        market.collateral_mint = ctx.accounts.collateral_mint.key();
        market.vault = ctx.accounts.vault.key();
        market.yield_vault = ctx.accounts.yield_vault.key();
        market.market_id = market_id;
        market.title = title;
        market.outcome_labels = outcome_labels;
        market.yes_prices = yes_prices;
        market.maintenance_bps = maintenance_bps;
        market.liquidation_discount_bps = liquidation_discount_bps;
        market.yield_apr_bps = yield_apr_bps;
        market.resolved = false;
        market.winning_outcome = 0;
        market.bump = ctx.bumps.market;
        Ok(())
    }

    /// Update seeded/oracle partition prices (enables per-tick O(N) margin checks on Solana).
    pub fn update_prices(ctx: Context<UpdatePrices>, new_yes_prices: Vec<u64>) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(!market.resolved, NettedError::AlreadyResolved);
        require!(
            new_yes_prices.len() == market.yes_prices.len(),
            NettedError::LengthMismatch
        );
        validate_partition_prices(&new_yes_prices)?;
        market.yes_prices = new_yes_prices;
        Ok(())
    }

    /// Module 2 & 3 (`Position` + `MarginEngine` + `CollateralVault`):
    /// Opens a netted portfolio position across the partition, computes
    /// `max_loss = total_cost - min_i payoff(i)` in O(N), locks only `max_loss`
    /// in the margin vault, and routes `freed_capital` into the Token-2022 yield vault.
    pub fn open_netted_portfolio(
        ctx: Context<OpenNettedPortfolio>,
        positions: Vec<OutcomeShares>,
        deposit_freed_to_yield_vault: bool,
    ) -> Result<()> {
        let market = &ctx.accounts.market;
        require!(!market.resolved, NettedError::AlreadyResolved);
        require!(
            positions.len() == market.yes_prices.len(),
            NettedError::LengthMismatch
        );

        let metrics = compute_partition_margin(&market.yes_prices, &positions, None)?;
        require!(metrics.max_loss > 0 || metrics.total_cost > 0, NettedError::EmptyPosition);

        // Transfer only `max_loss` into the margin collateral vault (not Polymarket's `total_cost`).
        if metrics.max_loss > 0 {
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.trader_token.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.trader.to_account_info(),
            };
            let cpi_ctx = CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
            token_interface::transfer_checked(
                cpi_ctx,
                metrics.max_loss as u64,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        // Optionally route freed capital (`total_cost - max_loss`) into the Token-2022 yield-bearing vault.
        // If false, the trader keeps freed capital directly in their wallet (requiring only `max_loss` upfront).
        let yield_principal = if deposit_freed_to_yield_vault && metrics.freed_capital > 0 {
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.trader_token.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.yield_vault.to_account_info(),
                authority: ctx.accounts.trader.to_account_info(),
            };
            let cpi_ctx = CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
            token_interface::transfer_checked(
                cpi_ctx,
                metrics.freed_capital as u64,
                ctx.accounts.collateral_mint.decimals,
            )?;
            metrics.freed_capital as u64
        } else {
            0
        };

        let clock = Clock::get()?;
        let portfolio = &mut ctx.accounts.portfolio;
        portfolio.owner = ctx.accounts.trader.key();
        portfolio.market = market.key();
        portfolio.positions = positions;
        portfolio.entry_cost = metrics.total_cost as u64;
        portfolio.locked_collateral = metrics.max_loss as u64;
        portfolio.freed_yield_principal = yield_principal;
        portfolio.accrued_yield = 0;
        portfolio.last_yield_ts = clock.unix_timestamp;
        portfolio.status = PortfolioStatus::Open;
        portfolio.bump = ctx.bumps.portfolio;

        emit!(PortfolioNettedEvent {
            trader: portfolio.owner,
            market: portfolio.market,
            polymarket_required: metrics.total_cost as u64,
            netted_locked: metrics.max_loss as u64,
            freed_to_yield_vault: yield_principal,
        });

        Ok(())
    }

    /// Module 3 & 5 (`MarginEngine` + `Liquidation` per-tick check):
    /// Recomputes live mark-to-market equity in O(N) after a price tick, accrues Token-2022 yield,
    /// and flags `PortfolioStatus::Liquidatable` if equity < maintenance margin.
    pub fn check_margin_and_accrue_yield(ctx: Context<CheckMargin>) -> Result<()> {
        let market = &ctx.accounts.market;
        let portfolio = &mut ctx.accounts.portfolio;
        require!(
            portfolio.status == PortfolioStatus::Open
                || portfolio.status == PortfolioStatus::Liquidatable,
            NettedError::PortfolioClosed
        );

        let clock = Clock::get()?;
        let elapsed = (clock.unix_timestamp - portfolio.last_yield_ts).max(0) as i128;
        if elapsed > 0 && portfolio.freed_yield_principal > 0 {
            let yield_delta = ((portfolio.freed_yield_principal as i128)
                * (market.yield_apr_bps as i128)
                * elapsed)
                / (BPS_DENOM * SECONDS_PER_YEAR);
            portfolio.accrued_yield = portfolio
                .accrued_yield
                .saturating_add(yield_delta as u64);
            portfolio.last_yield_ts = clock.unix_timestamp;
        }

        let metrics = compute_partition_margin(
            &market.yes_prices,
            &portfolio.positions,
            Some(portfolio.entry_cost as i128),
        )?;

        let effective_equity = (portfolio.locked_collateral as i128) + metrics.unrealized_pnl;
        let maintenance_req =
            (metrics.max_loss * (market.maintenance_bps as i128)) / BPS_DENOM;

        if effective_equity < maintenance_req {
            portfolio.status = PortfolioStatus::Liquidatable;
        } else {
            portfolio.status = PortfolioStatus::Open;
        }
        Ok(())
    }

    /// Module 5 (`Liquidation`): Executes fixed-discount liquidation for an unhealthy portfolio.
    pub fn execute_liquidation(ctx: Context<ExecuteLiquidation>) -> Result<()> {
        let market = &ctx.accounts.market;
        let portfolio = &mut ctx.accounts.portfolio;
        require!(
            portfolio.status == PortfolioStatus::Liquidatable,
            NettedError::NotLiquidatable
        );

        let metrics = compute_partition_margin(
            &market.yes_prices,
            &portfolio.positions,
            Some(portfolio.entry_cost as i128),
        )?;
        let discount = (metrics.max_loss
            * (market.liquidation_discount_bps as i128))
            / BPS_DENOM;
        let liquidator_bonus = discount.min(portfolio.locked_collateral as i128) as u64;

        let market_id_bytes = market.market_id.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"partition_market",
            market.authority.as_ref(),
            &market_id_bytes,
            &[market.bump],
        ];
        let signer = &[seeds];

        if liquidator_bonus > 0 {
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.liquidator_token.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                signer,
            );
            token_interface::transfer_checked(
                cpi_ctx,
                liquidator_bonus,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        portfolio.locked_collateral = portfolio.locked_collateral.saturating_sub(liquidator_bonus);
        portfolio.status = PortfolioStatus::Liquidated;
        Ok(())
    }

    /// Module 6 (`Resolution` — Admin-resolved for hackathon MVP; explicitly disclosed):
    /// Registers the winning partition outcome index.
    pub fn resolve_market(ctx: Context<ResolveMarket>, winning_outcome: u8) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(!market.resolved, NettedError::AlreadyResolved);
        require!(
            (winning_outcome as usize) < market.yes_prices.len(),
            NettedError::InvalidWinningOutcome
        );
        market.resolved = true;
        market.winning_outcome = winning_outcome;
        Ok(())
    }

    /// Settles and redeems position payout + freed Token-2022 yield principal.
    pub fn redeem_payout(ctx: Context<RedeemPayout>) -> Result<()> {
        let market = &ctx.accounts.market;
        let portfolio = &mut ctx.accounts.portfolio;
        require!(market.resolved, NettedError::NotResolved);
        require!(
            portfolio.status != PortfolioStatus::Settled,
            NettedError::AlreadySettled
        );

        let market_id_bytes = market.market_id.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"partition_market",
            market.authority.as_ref(),
            &market_id_bytes,
            &[market.bump],
        ];
        let signer = &[seeds];

        let position_payout: u64 = if portfolio.status == PortfolioStatus::Liquidated {
            0
        } else {
            let metrics = compute_partition_margin(
                &market.yes_prices,
                &portfolio.positions,
                Some(portfolio.entry_cost as i128),
            )?;
            let winner_payoff = metrics.payoffs[market.winning_outcome as usize];
            let net_equity = (portfolio.locked_collateral as i128) + winner_payoff
                - (portfolio.entry_cost as i128);
            net_equity.max(0) as u64
        };

        if position_payout > 0 {
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.trader_token.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                signer,
            );
            token_interface::transfer_checked(
                cpi_ctx,
                position_payout,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        if portfolio.freed_yield_principal > 0 {
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.yield_vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.trader_token.to_account_info(),
                authority: ctx.accounts.market.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                signer,
            );
            token_interface::transfer_checked(
                cpi_ctx,
                portfolio.freed_yield_principal,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        portfolio.locked_collateral = 0;
        portfolio.freed_yield_principal = 0;
        portfolio.status = PortfolioStatus::Settled;
        Ok(())
    }
}

fn validate_partition_prices(prices: &[u64]) -> Result<()> {
    let mut sum: i128 = 0;
    for &p in prices {
        require!((p as i128) <= SCALE, NettedError::InvalidPrice);
        sum += p as i128;
    }
    require!(sum == SCALE, NettedError::InvalidPricesSum);
    Ok(())
}

/// Core O(N) partition margin calculation (`max_loss = total_cost - min_i payoff(i)`).
fn compute_partition_margin(
    yes_prices: &[u64],
    positions: &[OutcomeShares],
    override_entry_cost: Option<i128>,
) -> Result<MarginMetrics> {
    let mut total_no: i128 = 0;
    let mut mark_cost: i128 = 0;

    for (pos, &yes_price) in positions.iter().zip(yes_prices.iter()) {
        let yes = pos.yes_shares as i128;
        let no = pos.no_shares as i128;
        let p = yes_price as i128;
        let no_p = SCALE - p;
        total_no = total_no.checked_add(no).ok_or(NettedError::MathOverflow)?;
        mark_cost = mark_cost
            .checked_add((yes * p + no * no_p) / SCALE)
            .ok_or(NettedError::MathOverflow)?;
    }

    let total_cost = override_entry_cost.unwrap_or(mark_cost);
    let mut payoffs = Vec::with_capacity(positions.len());
    let mut min_payoff = i128::MAX;

    for pos in positions {
        let payoff = (pos.yes_shares as i128) + total_no - (pos.no_shares as i128);
        if payoff < min_payoff {
            min_payoff = payoff;
        }
        payoffs.push(payoff);
    }

    let max_loss = (total_cost - min_payoff).max(0);
    let freed_capital = (total_cost - max_loss).max(0);
    let unrealized_pnl = mark_cost - total_cost;

    Ok(MarginMetrics {
        total_cost,
        payoffs,
        max_loss,
        freed_capital,
        mark_to_market_value: mark_cost,
        unrealized_pnl,
    })
}

struct MarginMetrics {
    total_cost: i128,
    payoffs: Vec<i128>,
    max_loss: i128,
    freed_capital: i128,
    mark_to_market_value: i128,
    unrealized_pnl: i128,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct OutcomeShares {
    pub yes_shares: u64,
    pub no_shares: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum PortfolioStatus {
    Open,
    Liquidatable,
    Liquidated,
    Settled,
}

#[account]
pub struct PartitionMarket {
    pub authority: Pubkey,
    pub collateral_mint: Pubkey,
    pub vault: Pubkey,
    pub yield_vault: Pubkey,
    pub market_id: u64,
    pub title: String,
    pub outcome_labels: Vec<String>,
    pub yes_prices: Vec<u64>,
    pub maintenance_bps: u16,
    pub liquidation_discount_bps: u16,
    pub yield_apr_bps: u16,
    pub resolved: bool,
    pub winning_outcome: u8,
    pub bump: u8,
}

#[account]
pub struct PortfolioAccount {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub positions: Vec<OutcomeShares>,
    pub entry_cost: u64,
    pub locked_collateral: u64,
    pub freed_yield_principal: u64,
    pub accrued_yield: u64,
    pub last_yield_ts: i64,
    pub status: PortfolioStatus,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct CreatePartitionMarket<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = authority,
        space = 8 + 32*4 + 8 + 84 + (4 + MAX_OUTCOMES * 36) + (4 + MAX_OUTCOMES * 8) + 2*3 + 1 + 1 + 1,
        seeds = [b"partition_market", authority.key().as_ref(), &market_id.to_le_bytes()],
        bump
    )]
    pub market: Account<'info, PartitionMarket>,
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub yield_vault: InterfaceAccount<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePrices<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub market: Account<'info, PartitionMarket>,
}

#[derive(Accounts)]
pub struct OpenNettedPortfolio<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(has_one = collateral_mint, has_one = vault, has_one = yield_vault)]
    pub market: Account<'info, PartitionMarket>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub yield_vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        payer = trader,
        space = 8 + 32*2 + (4 + MAX_OUTCOMES * 16) + 8*5 + 1 + 1,
        seeds = [b"portfolio", market.key().as_ref(), trader.key().as_ref()],
        bump
    )]
    pub portfolio: Account<'info, PortfolioAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CheckMargin<'info> {
    pub market: Account<'info, PartitionMarket>,
    #[account(mut, has_one = market)]
    pub portfolio: Account<'info, PortfolioAccount>,
}

#[derive(Accounts)]
pub struct ExecuteLiquidation<'info> {
    pub liquidator: Signer<'info>,
    #[account(has_one = collateral_mint, has_one = vault)]
    pub market: Account<'info, PartitionMarket>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, has_one = market)]
    pub portfolio: Account<'info, PortfolioAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub liquidator_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ResolveMarket<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub market: Account<'info, PartitionMarket>,
}

#[derive(Accounts)]
pub struct RedeemPayout<'info> {
    pub trader: Signer<'info>,
    #[account(has_one = collateral_mint, has_one = vault, has_one = yield_vault)]
    pub market: Account<'info, PartitionMarket>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, has_one = market, constraint = portfolio.owner == trader.key())]
    pub portfolio: Account<'info, PortfolioAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub yield_vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct PortfolioNettedEvent {
    pub trader: Pubkey,
    pub market: Pubkey,
    pub polymarket_required: u64,
    pub netted_locked: u64,
    pub freed_to_yield_vault: u64,
}

#[error_code]
pub enum NettedError {
    #[msg("Partition must contain between 2 and 8 mutually exclusive outcomes.")]
    InvalidOutcomeCount,
    #[msg("Vector length mismatch.")]
    LengthMismatch,
    #[msg("String exceeds maximum allowed length.")]
    StringTooLong,
    #[msg("Outcome price exceeds $1.00 scale.")]
    InvalidPrice,
    #[msg("Partition prices must sum to exactly $1.00 (1_000_000).")]
    InvalidPricesSum,
    #[msg("Market is already resolved.")]
    AlreadyResolved,
    #[msg("Market is not resolved yet.")]
    NotResolved,
    #[msg("Portfolio has no positions.")]
    EmptyPosition,
    #[msg("Portfolio is already settled or liquidated.")]
    PortfolioClosed,
    #[msg("Portfolio health is above maintenance margin.")]
    NotLiquidatable,
    #[msg("Invalid winning outcome index.")]
    InvalidWinningOutcome,
    #[msg("Portfolio already settled.")]
    AlreadySettled,
    #[msg("Arithmetic overflow.")]
    MathOverflow,
}
